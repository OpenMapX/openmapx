import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AdminExtensionPreviewRequest,
  HOST_EXTENSION_REQUEST_BYTES,
  HOST_EXTENSION_RESPONSE_BYTES,
  type HostExtensionInspections,
  type HostExtensionRequest,
  type HostExtensionResponse,
  hostExtensionRequestSchema,
  hostExtensionResponseSchema,
} from "@openmapx/core/api-contracts";
import { COMPONENT_ID_PATTERN } from "@openmapx/core/component-id";
import { services } from "@openmapx/core/server";
import { execa } from "execa";
import { z } from "zod";
import { CommunityRepositoryStore } from "./community-repositories";
import { appendControlAudit } from "./control-audit";
import { cliProcessOptions } from "./execution-deadline";
import { dockerHostPathProbe } from "./extension-resources";
import { assertDormantRecipient, DormantSecretError } from "./extension-values";
import {
  installedCommandContainer,
  withInstalledCommandSignals,
} from "./installed-command-container";
import { IntegrationStore } from "./integration-store";
import { log } from "./output";
import { repoPaths } from "./paths";
import { loadRegistryWithSelection } from "./service-selection";

/** Only locally authored messages may reach the terminal. */
export class HostExtensionError extends Error {
  constructor(
    message: string,
    /** Why the API refused the request. */
    readonly reason?: keyof typeof REFUSALS,
  ) {
    super(message);
  }
}
const CATALOG_OUTDATED =
  "Select Refresh catalogue under Admin → Extensions and review the extension again. If that does not help, the catalog's maintainer has to update the entry.";
const REFUSALS = {
  invalid: "The extension request is invalid.",
  "manifest-digest": `The downloaded extension.json does not match the catalog's manifestSha256. ${CATALOG_OUTDATED}`,
  "catalog-version": `The catalog lists another version than the downloaded extension.json. ${CATALOG_OUTDATED}`,
  "already-enabled": "This extension is already enabled.",
  "erasures-pending":
    "This extension has pending erasure requests. Resolve them before removing it.",
  "not-retained": "There is no retained data to purge for this extension.",
  "inventory-repair":
    "Repair the missing extension inventory before retrying this settings change.",
  reinstall:
    "Missing extension host record. Rebuild the instance and reinstall the extension with openmapx ext install.",
  unavailable: "The installed API could not verify the extension request. Check the API.",
  busy: "An operation is already in progress. Check Admin → Activity before trying again.",
  "not-offered": "The catalog does not offer this extension. Check the ID and refresh the catalog.",
  "not-installed":
    "This extension is not installed. Check the ID under Admin → Extensions → Installed. Nothing was changed.",
  "already-installed": "This extension is already installed.",
  review: "Review the extension again with openmapx ext preview and use its confirmation.",
  settings:
    "Check the extension settings against the review. Pass secrets through a settings file or standard input.",
  revoked: "This version is withdrawn or covered by a critical advisory.",
  incompatible: "This extension is incompatible with the installed release.",
  "update-open": "A release update is open. Run openmapx update status on the host.",
} satisfies Record<Extract<HostExtensionResponse, { outcome: "refused" }>["reason"], string>;
const UNKNOWN = "The API did not confirm the result. Recover the pending extension on this host.";
const UNAVAILABLE =
  "Cannot verify a single healthy API container from this installation's applied configuration. Check the stack on this host.";

function checkUpdate(infraDir: string) {
  if (services.openReleaseUpdate(infraDir)) throw new HostExtensionError(REFUSALS["update-open"]);
}

async function installedApi(infraDir: string): Promise<string> {
  checkUpdate(infraDir);
  const id = await installedCommandContainer(infraDir, "api");
  if (!id) throw new HostExtensionError(UNAVAILABLE);
  checkUpdate(infraDir);
  return id;
}

export async function sendHostExtension(request: HostExtensionRequest) {
  const parsed = hostExtensionRequestSchema.safeParse(request);
  if (!parsed.success) throw new HostExtensionError(REFUSALS.invalid);
  const input = JSON.stringify(parsed.data);
  if (Buffer.byteLength(input) > HOST_EXTENSION_REQUEST_BYTES)
    throw new HostExtensionError(REFUSALS.invalid);
  const readOnly =
    request.action === "preview" || request.action === "resolve" || request.action === "preflight";
  const action = `extension.${request.action}`;
  let infraDir: string;
  let id: string;
  let options: ReturnType<typeof cliProcessOptions>;
  let deadline: number;
  try {
    infraDir = repoPaths().infraDir;
    id = await installedApi(infraDir);
    // Docker can leave the exec process running after its client exits.
    // Bound the command itself and leave time to receive its final response.
    const start = Date.now();
    options = cliProcessOptions(180_000);
    deadline = start + (options.timeout ?? 180_000) - 5_000;
    if (deadline <= Date.now()) {
      throw new HostExtensionError(
        "Too little time remains for the extension request. Nothing was sent.",
      );
    }
    if (!readOnly) appendControlAudit(infraDir, { action, phase: "requested" });
  } catch (error) {
    if (error instanceof HostExtensionError) throw error;
    throw new HostExtensionError(
      "Could not verify the installation or write its control audit. Nothing was sent.",
    );
  }
  const recordFailure = (reason?: keyof typeof REFUSALS) => {
    if (readOnly) return;
    try {
      appendControlAudit(
        infraDir,
        reason ? { action, phase: "refused", reason } : { action, phase: "unconfirmed" },
      );
    } catch {
      log.warn("The host control audit could not record the result.");
    }
  };
  let response: HostExtensionResponse;
  try {
    const result = await withInstalledCommandSignals(options.cancelSignal, (cancelSignal) =>
      execa(
        "docker",
        [
          "exec",
          "-i",
          "-e",
          `OPENMAPX_EXTENSION_DEADLINE_AT=${deadline}`,
          id,
          "node",
          // Allow room for the API modules and a full review while sharing
          // the container with the server, which has a larger heap budget.
          "--max-old-space-size=384",
          "--import",
          "tsx/esm",
          "/app/apps/api/dist/extension-host.js",
        ],
        {
          ...options,
          cancelSignal,
          env: services.composeEnvironment(),
          extendEnv: false,
          input,
          maxBuffer: HOST_EXTENSION_RESPONSE_BYTES,
          stderr: "ignore",
          reject: false,
        },
      ),
    );
    if (
      result.exitCode !== 0 ||
      typeof result.stdout !== "string" ||
      Buffer.byteLength(result.stdout) > HOST_EXTENSION_RESPONSE_BYTES
    )
      throw new Error();
    response = hostExtensionResponseSchema.parse(JSON.parse(result.stdout));
    if (
      response.outcome !== "refused" &&
      response.outcome !==
        (request.action === "preflight"
          ? "admitted"
          : request.action === "resolve"
            ? "resolved"
            : readOnly
              ? "preview"
              : "reconciled")
    )
      throw new Error();
  } catch {
    recordFailure();
    // The request may already have committed. Never retry a lost response.
    throw new HostExtensionError(
      readOnly ? `No valid reply from the installed API for ${action}. Check the API.` : UNKNOWN,
    );
  }
  if (response.outcome === "refused") {
    recordFailure(response.reason);
    if (response.reason === "unavailable")
      throw new HostExtensionError(`The installed API could not verify ${action}. Check the API.`);
    if (readOnly && response.reason === "review")
      throw new HostExtensionError(
        "The host refused this extension. Check its source and compatibility.",
      );
    throw new HostExtensionError(REFUSALS[response.reason], response.reason);
  }
  return response;
}
type Resolved = Extract<HostExtensionResponse, { outcome: "resolved" }>;

export function extensionStores() {
  const { root, infraDir } = repoPaths();
  const uid = process.geteuid?.() ?? 0;
  const store = new CommunityRepositoryStore({
    rootDir: root,
    uid,
    loadAuthority: async () => {
      const release = await services.captureReleaseServiceAuthority(root);
      const recorded = services.loadRecordedCommunityState(root);
      return {
        revisionId: release.digest,
        services: [...release.services, ...recorded.services.map((entry) => entry.service)],
        retiredServices: recorded.incompatible.flatMap(({ serviceIds, ...repo }) =>
          serviceIds.map((serviceId) => ({ ...repo, serviceId })),
        ),
      };
    },
    hostPathExists: dockerHostPathProbe(
      async (file, args, { signal, timeout, maxBuffer }) => {
        const { stdout, stderr } = await execa(file, args, {
          cancelSignal: signal,
          timeout,
          maxBuffer,
        });
        return { stdout, stderr };
      },
      infraDir,
      services.serviceContainerName("api"),
    ),
  });
  const integrations = new IntegrationStore({
    rootDir: root,
    uid,
    builtInIds: () =>
      new Set(
        (
          services.embeddedBuiltInIntegrationManifests() ??
          services.checkoutBuiltInIntegrationManifests(root)
        ).ids,
      ),
  });
  return { store, integrations };
}

/** Inspect in disposable staging directories. Never publish or recover a store here. */
const serviceRepositoryInspectionSchema = z.strictObject({
  url: z
    .string()
    .max(2048)
    .regex(/^https:\/\/[a-z0-9.-]+\/[^\s?#]+$/),
  ref: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)
    .optional(),
  serviceIds: z.array(z.string().regex(COMPONENT_ID_PATTERN)).min(1).max(64),
});
const catalogIntegrationInspectionSchema = z.strictObject({
  source: z.strictObject({
    kind: z.literal("artifact"),
    url: services.extensionLocatorSchema.transform(services.canonicalExtensionLocator),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
});

/** The stores bound the problems; their text can quote the package. */
function componentRefusal(component: string, problems: string[]) {
  return new HostExtensionError(
    `This extension cannot be installed here. ${component}: ${problems.join("; ")}. Nothing was changed.`,
  );
}

async function inspectLocally(
  resolved: Resolved,
  stagingRoot: string,
  signal: AbortSignal,
  schemas: Map<string, { configSchema?: Record<string, unknown> }>,
): Promise<HostExtensionInspections> {
  const { store, integrations } = extensionStores();
  const { manifest } = resolved;

  const result: HostExtensionInspections = {
    identity: services.extensionReviewIdentity(resolved),
    repositories: [],
    integrations: [],
  };
  const declared = manifest.services ?? [];
  for (const component of declared) {
    if (result.repositories.some((repo) => repo.url === component.repo)) continue;
    const {
      url,
      valid,
      problems,
      commit,
      missingHostPaths,
      services: entries,
    } = await store.inspect(
      serviceRepositoryInspectionSchema.parse({
        url: component.repo,
        ref: component.ref,
        serviceIds: declared.filter((s) => s.repo === component.repo).map((s) => s.service),
      }),
      signal,
      stagingRoot,
    );
    if (!valid || url !== component.repo)
      throw componentRefusal(
        `Repository ${component.repo}`,
        valid ? [`Its address must be ${url}`] : problems,
      );
    result.repositories.push({ url, commit, missingHostPaths, services: entries });
  }
  for (const { id, artifact, sha256 } of manifest.integrations ?? []) {
    const checked = await integrations.inspect(
      catalogIntegrationInspectionSchema.parse({
        source: { kind: "artifact", url: artifact, sha256 },
      }),
      signal,
      stagingRoot,
    );
    if (!checked.valid || checked.integrationId !== id || !checked.manifest)
      throw componentRefusal(
        `Integration "${id}"`,
        checked.valid ? [`The archive installs "${checked.integrationId}"`] : checked.problems,
      );
    const { backend, frontend, configSchema } = checked.manifest;
    schemas.set(id, { configSchema: configSchema as Record<string, unknown> | undefined });
    const hasEntry = (section: unknown) =>
      typeof (section as { entry?: unknown } | null)?.entry === "string";
    // Review checks declared recipients, their types and secret markers. Only
    // a supplied default needs the field's complete validation constraints.
    const fields = (
      configSchema as { properties?: Record<string, Record<string, unknown>> } | undefined
    )?.properties;
    const projected = new Map<string, Record<string, unknown>>();
    for (const entry of manifest.config ?? []) {
      for (const target of entry.targets) {
        if (!("component" in target) || target.component !== `integration:${id}`) continue;
        if (!fields || !Object.hasOwn(fields, target.key)) continue;
        const field = fields[target.key];
        if (!field) continue;
        projected.set(
          target.key,
          entry.default && !entry.secret
            ? field
            : {
                type: field.type,
                "x-openmapx-secret": field["x-openmapx-secret"],
              },
        );
      }
    }
    result.integrations.push({
      id,
      sha256,
      backend: hasEntry(backend),
      web: hasEntry(frontend),
      ...(projected.size ? { configSchema: { properties: Object.fromEntries(projected) } } : {}),
    });
  }
  return result;
}

// The API confirms the inspected bytes. Only the host knows which services
// those bytes will start, including dependencies of existing selections.
export function planExtensionInstall(
  { resolved, inspected, preview }: Awaited<ReturnType<typeof reviewHostExtension>>,
  loaded: services.LoadedService[],
  roots: string[],
  skip: string[] = [],
) {
  const components = resolved.manifest.services ?? [];
  if (skip.some((id) => !components.some((s) => s.service === id && s.default === "on")))
    throw new HostExtensionError(
      "Use --skip-service only for an optional service that defaults to on.",
    );
  const addedRoots = components
    .filter(
      (s) =>
        !roots.includes(s.service) &&
        (!s.optional || (s.default === "on" && !skip.includes(s.service))),
    )
    .map((s) => s.service);
  const optional = components.filter((s) => s.optional);
  if (!optional.length) return { addedRoots, preview };
  const { enabledIds } = services.expandServiceSelection(
    [
      ...loaded,
      ...Array.from(inspected.values(), ({ manifest }) => ({
        manifest,
        directory: "",
        isBuiltIn: false,
        enabled: false,
      })),
    ],
    [...roots, ...addedRoots],
  );
  if (skip.some((id) => enabledIds.has(id)))
    throw new HostExtensionError(
      "A service named with --skip-service is required by the selection.",
    );
  const optionalServicesToStart = optional.map((s) => s.service).filter((id) => enabledIds.has(id));
  if (!optionalServicesToStart.length && !optional.some((s) => s.default === "on"))
    return { addedRoots, preview: { ...preview, optionalServicesToStart } };
  const manifests = new Map([...inspected].map(([id, entry]) => [id, entry.manifest]));
  const problems = [
    ...preview.problems,
    ...services.extensionServiceSettingProblems(
      resolved.manifest,
      manifests,
      optionalServicesToStart,
    ),
  ];
  const settings = services.describeExtensionSettings(
    resolved.manifest,
    manifests,
    new Set(preview.settings.filter((s) => s.hasValue).map((s) => s.key)),
    enabledIds,
  );
  const confirmation =
    problems.length || !preview.confirmation
      ? null
      : services.sha256Hex(
          Buffer.from(
            services.fingerprintJson({
              confirmation: preview.confirmation,
              addedRoots,
              optionalServicesToStart,
            }),
          ),
        );
  return {
    addedRoots,
    enabledIds,
    preview: { ...preview, settings, problems, optionalServicesToStart, confirmation },
  };
}

export async function previewHostExtension(target: AdminExtensionPreviewRequest, skip?: string[]) {
  const review = await reviewHostExtension(target);
  if (review.resolved.installedVersion !== null) {
    if (skip?.length) throw new HostExtensionError("Use --skip-service only for a new install.");
    return review.preview;
  }
  if (!skip?.length && !review.resolved.manifest.services?.some((s) => s.optional))
    return review.preview;
  const { registry, applied } = await loadRegistryWithSelection();
  return planExtensionInstall(review, registry.list(), applied.requestedIds, skip).preview;
}

export async function reviewHostExtension(target: AdminExtensionPreviewRequest) {
  const resolved = await sendHostExtension({ action: "resolve", target });
  if (resolved.outcome !== "resolved") throw new HostExtensionError(REFUSALS.unavailable);
  try {
    const parent = services.readExtensionRecord(repoPaths().infraDir, resolved.manifest.id);
    const values = new Map<string, ReturnType<typeof services.readExtensionValues>[number]>();
    if (parent) {
      const problem =
        services.extensionSettingUpdateProblem(parent.next.manifest, resolved.manifest) ??
        services.keptGeneratedSettingProblem(parent.next, resolved)?.message;
      if (problem) throw new HostExtensionError(problem);
      for (const value of services.readExtensionValues(repoPaths().infraDir, parent.next, true)) {
        if ("dormant" in value) {
          const entry = resolved.manifest.config?.find((c) => c.key === value.key);
          if (entry) assertDormantRecipient(resolved, value, entry);
        } else values.set(value.key, value);
      }
    }
    const options = cliProcessOptions(180_000);
    const timeout = AbortSignal.timeout(options.timeout ?? 180_000);
    const signal = options.cancelSignal
      ? AbortSignal.any([options.cancelSignal, timeout])
      : timeout;
    const schemas = new Map<string, { configSchema?: Record<string, unknown> }>();
    const inspections = await withInstalledCommandSignals(signal, async (cancelSignal) => {
      const scratch = mkdtempSync(join(realpathSync(tmpdir()), "openmapx-preview-"));
      try {
        return await inspectLocally(resolved, scratch, cancelSignal, schemas);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });
    const { inspected, integrations, repositories } = services.checkedExtensionInspections(
      resolved,
      inspections,
    );
    const result = await sendHostExtension({
      action: "preview",
      target,
      inspections,
    });
    if (result.outcome !== "preview") throw new HostExtensionError(REFUSALS.unavailable);
    const { preview } = result;
    const { manifest } = resolved;
    const components = services.extensionReviewComponents(inspected, integrations, repositories);
    const settings = services.describeExtensionSettings(
      manifest,
      new Map([...inspected].map(([id, entry]) => [id, entry.manifest])),
      new Set(),
    );
    // The API alone knows the other providers and stored keys. Rebuild
    // everything the local bytes determine, including credential recipients.
    const expected = services.extensionReviewFingerprint(resolved, {
      ...components,
      settings,
      providedCapabilities: preview.providedCapabilities,
    });
    if (
      preview.extension.id !== manifest.id ||
      preview.extension.name !== manifest.name ||
      preview.extension.version !== manifest.version ||
      preview.sourceTrust !== resolved.sourceTrust ||
      preview.sourceUrl !== (resolved.sourceUrl ?? null) ||
      expected !== services.extensionReviewFingerprint(resolved, preview) ||
      (preview.confirmation !== null && preview.confirmation !== expected)
    )
      throw new HostExtensionError(REFUSALS.review);
    if (parent) {
      // Only the operator can observe whether a private value is set.
      for (const setting of preview.settings) {
        const value = values.get(setting.key);
        if (services.hostOwnsSetting(setting))
          setting.hasValue = value !== undefined && "sealed" in value === setting.secret;
      }
      if (preview.changes)
        preview.changes.addedRequiredSettings = preview.settings
          .filter((setting) => setting.required && !setting.hasValue)
          .map((setting) => setting.key);
    }
    return {
      preview,
      resolved,
      inspections,
      inspected,
      schemas,
    };
  } catch (error) {
    if (error instanceof HostExtensionError) throw error;
    if (error instanceof DormantSecretError) throw new HostExtensionError(error.message);
    throw new HostExtensionError(
      "The host could not inspect the extension for review. Check access to its repositories and archives.",
    );
  }
}
/** A restored instance can take time to start. Only wait before delivery,
 * never retry an exec whose result is unknown. */
export async function reconcileRestoredExtensions(infraDir: string) {
  const records = services.stableExtensionRecords(infraDir);
  if (!records.length) return;
  const until = Date.now() + 120_000;
  while (!(await installedCommandContainer(infraDir, "api"))) {
    if (Date.now() >= until) throw new HostExtensionError(UNAVAILABLE);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  for (const record of records) await reconcileStableExtension(infraDir, record);
}

export async function reconcileStableExtension(
  infraDir: string,
  record: services.ExtensionDecision,
) {
  const { config } = services.integrationSettingProjection(record.manifest);
  const deltas = services
    .readExtensionValues(infraDir, record)
    .filter((value) => config.some((entry) => entry.key === value.key));
  await sendHostExtension({
    action: "reconcile",
    target: {
      id: record.manifest.id,
      transactionId: record.transactionId,
      deltas,
    },
  });
  appendControlAudit(infraDir, {
    action: "extension.reconcile",
    phase: "succeeded",
    id: record.manifest.id,
  });
}
