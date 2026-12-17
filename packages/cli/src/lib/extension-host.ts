import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AdminExtensionInstallRequest,
  type AdminExtensionPreviewRequest,
  HOST_EXTENSION_REQUEST_BYTES,
  HOST_EXTENSION_RESPONSE_BYTES,
  type HostExtensionInspections,
  type HostExtensionRequest,
  type HostExtensionResponse,
  hostExtensionRequestSchema,
  hostExtensionResponseSchema,
} from "@openmapx/core/api-contracts";
import {
  catalogIntegrationInspectionSchema,
  serviceRepositoryInspectionSchema,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { execa } from "execa";
import { CommunityRepositoryStore } from "./community-repositories";
import { appendControlAudit } from "./control-audit";
import { cliProcessOptions } from "./execution-deadline";
import { dockerHostPathProbe } from "./extension-resources";
import { hostOnlyRefusal } from "./host-only";
import {
  installedCommandContainer,
  withInstalledCommandSignals,
} from "./installed-command-container";
import { IntegrationStore } from "./integration-store";
import { log } from "./output";
import { repoPaths } from "./paths";

/** Only locally authored messages may reach the terminal. */
export class HostExtensionError extends Error {}
const REFUSALS = {
  invalid: "The extension request is invalid.",
  "already-enabled": "This extension is already enabled.",
  "erasures-pending":
    "This extension has pending erasure requests. Resolve them before removing it with --keep-data.",
  "not-retained": "There is no retained data to purge for this extension.",
  "inventory-repair":
    "Repair the missing extension inventory before retrying this settings change.",
  recovery: "An earlier change needs recovery. Check Admin → Activity for the job.",
  unavailable:
    "The installed API could not verify the extension request. Check the API and operations agent.",
  busy: "An operation is already in progress. Check Admin → Activity before trying again.",
  "not-offered": "The catalog does not offer this extension. Check the ID and refresh the catalog.",
  "not-installed": "This extension is not installed.",
  "already-installed": "This extension is already installed.",
  review: "Review the extension again with openmapx ext preview and use its confirmation.",
  settings:
    "Check the extension settings against the review. Pass secrets through a settings file or standard input.",
  revoked: "This version is withdrawn or covered by a critical advisory.",
  incompatible: "This extension is incompatible with the installed release.",
  "update-open": "A release update is open. Run openmapx update status on the host.",
} satisfies Record<Extract<HostExtensionResponse, { outcome: "refused" }>["reason"], string>;
const UNKNOWN = "The API did not confirm the result. Check Admin → Activity before trying again.";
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
  const refusal = hostOnlyRefusal(`ext ${request.action}`);
  if (refusal) throw new HostExtensionError(refusal);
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
              : request.action === "reconcile"
                ? "reconciled"
                : "queued")
    )
      throw new Error();
  } catch {
    recordFailure();
    // The request may already have committed. Never retry a lost response.
    throw new HostExtensionError(readOnly ? REFUSALS.unavailable : UNKNOWN);
  }
  if (response.outcome === "refused") {
    recordFailure(response.reason);
    if (request.action === "purge" && response.reason === "already-installed")
      throw new HostExtensionError(
        "This extension is still installed. To remove it and delete its data, use openmapx ext remove <id> --remove-data.",
      );
    if (readOnly && response.reason === "review")
      throw new HostExtensionError(
        "The host refused this extension. Check its source and compatibility.",
      );
    throw new HostExtensionError(REFUSALS[response.reason]);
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
      commit,
      missingHostPaths,
      services: entries,
    } = await store.inspect(
      serviceRepositoryInspectionSchema.parse({
        kind: "serviceRepository.inspect",
        url: component.repo,
        ref: component.ref,
        serviceIds: declared.filter((s) => s.repo === component.repo).map((s) => s.service),
      }),
      signal,
      stagingRoot,
    );
    if (!valid || url !== component.repo) throw new HostExtensionError(REFUSALS.review);
    result.repositories.push({ url, commit, missingHostPaths, services: entries });
  }
  for (const { id, artifact, sha256 } of manifest.integrations ?? []) {
    const checked = await integrations.inspect(
      catalogIntegrationInspectionSchema.parse({
        kind: "catalogIntegration.inspect",
        source: { kind: "artifact", url: artifact, sha256 },
      }),
      signal,
      stagingRoot,
    );
    if (!checked.valid || checked.integrationId !== id || !checked.manifest)
      throw new HostExtensionError(REFUSALS.review);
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

export async function previewHostExtension(target: AdminExtensionPreviewRequest) {
  return (await reviewHostExtension(target)).preview;
}

export async function reviewHostExtension(
  target: AdminExtensionPreviewRequest,
  includeTransfers = false,
) {
  const resolved = await sendHostExtension({ action: "resolve", target });
  if (resolved.outcome !== "resolved") throw new HostExtensionError(REFUSALS.unavailable);
  try {
    // An agent restart cleans its own staging names. A host review must
    // neither race that cleanup nor write into an installed store.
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
      ...(includeTransfers ? { includeTransfers: true } : {}),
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
    return { preview, resolved, inspections, inspected, schemas, transfers: result.transfers };
  } catch (error) {
    if (error instanceof HostExtensionError) throw error;
    throw new HostExtensionError(REFUSALS.unavailable);
  }
}
async function enqueue(request: Exclude<HostExtensionRequest, { action: "preview" | "resolve" }>) {
  const result = await sendHostExtension(request);
  if (result.outcome !== "queued") throw new HostExtensionError(UNKNOWN);
  const { jobId } = result;
  try {
    appendControlAudit(repoPaths().infraDir, {
      action: `extension.${request.action}`,
      phase: "queued",
      jobId,
    });
  } catch {
    log.warn(
      "The job was accepted but its id could not be written to the host control audit. Keep the job id below.",
    );
  }
  return { jobId };
}
export function installHostExtension(target: AdminExtensionInstallRequest) {
  return enqueue({ action: "install", target });
}
export function updateHostExtension(
  target: Extract<HostExtensionRequest, { action: "update" }>["target"],
) {
  return enqueue({ action: "update", target });
}

export function changeHostExtension(
  request: Extract<HostExtensionRequest, { action: "enable" | "disable" | "remove" | "purge" }>,
) {
  return enqueue(request);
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
  for (const record of records) {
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
}
