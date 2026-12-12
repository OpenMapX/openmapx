import { createHash } from "node:crypto";
import {
  type AdminExtensionPreviewRequest,
  EXTENSION_SECRET_SETTING_VALUE_MAX_LENGTH,
  EXTENSION_SETTING_VALUE_MAX_LENGTH,
} from "@openmapx/core/api-contracts";
import { services as coreServices } from "@openmapx/core/server";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { backupStoreHolder } from "../services/backup-store-holder";
import {
  DIRECT_OPS_IDEMPOTENCY_HEADER,
  parseDirectOpsIdempotency,
} from "../services/direct-ops-idempotency";
import {
  activeJobRefusal,
  admitDisable,
  admitEnable,
  admitPurge,
  admitRemove,
  installedExtensionStates,
} from "../services/extension-admin-state";
import {
  hasNewerVersion,
  type SelectedCatalogEntry,
  setPrereleaseOptIn,
} from "../services/extension-catalog-select";
import { criticalAdvisoryFor } from "../services/extension-critical-advisory";
import {
  ExtensionPreflightError,
  type ExtensionRefusalCode,
  REVOCATION_UNVERIFIED_MESSAGE,
} from "../services/extension-errors";
import { normalizeExtensionInstallPayload } from "../services/extension-install-payload";
import { readExtensionPolicy } from "../services/extension-policy";
import { reviewExtensionInstallRequest } from "../services/extension-preview";
import {
  describeExtensionSettings,
  extensionSettingValueProblems,
  installedExtensionManifest,
  readExtensionSettingRows,
  saveExtensionSettings,
  sealExtensionSettings,
  storedSettingAttention,
} from "../services/extension-settings";
import {
  ExtensionSettingsRequestBusy,
  ExtensionSettingsRequestConflict,
  extensionSettingsReloadPayload,
  extensionSettingsRequestDigest,
  extensionSettingsRequestRecord,
  findExtensionSettingsReload,
  findRecordedExtensionSettingsRequest,
  withExtensionSettingsRequestLock,
} from "../services/extension-settings-request";
import {
  addExtensionSource,
  type ExtensionCatalogEntry,
  getCatalogListing,
  getExtensionCatalog,
  getExtensionCatalogEntry,
  getExtensionCatalogWithWarnings,
  getKillSwitch,
  isExtensionCompatible,
  type KillSwitch,
  listExtensionSources,
  listInstalledExtensions,
  normalizeExtensionLocator,
  PLATFORM_VERSION,
  removeExtensionSource,
  resolveDirectExtensionManifest,
  resolveExtensionManifest,
} from "../services/extension-store";
import { ExtensionStoreError } from "../services/extension-store-error";
import { jobRunner } from "../services/job-runner";
import {
  refuseWhileUpdateOpen,
  UpdateOpenConflict,
  UpdateOpenUnknown,
} from "../services/open-update-guard";
import {
  lookupMaintenanceJob,
  MaintenanceRequestConflict,
} from "../services/retained-maintenance-job";
import { getServiceRegistry } from "../services/service-registry";
import { writeAuditLog } from "../utils/audit-log";
import { extensionPreviewLimit, storeInstallLimit } from "../utils/rate-limit";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth";
import { safeErrorClass, summarizeExternalUrl } from "../utils/safe-log-fields";
import { registerExtensionAdminRoute } from "./admin-extension-contract";

const { computeServiceSecurityRating, describeGrants } = coreServices;

/** The manifests of an extension's registered components, for its settings. */
async function settingComponents(manifest: coreServices.ExtensionManifest) {
  // Loaded on use: the integration host pulls in the whole runtime.
  const { getAllIntegrations } = await import("../integration-host");
  const registry = getServiceRegistry();
  const services = new Map<string, coreServices.ServiceManifest>();
  for (const { service } of manifest.services ?? []) {
    const loaded = registry.get(service);
    if (loaded) services.set(service, loaded.manifest);
  }
  const integrations = new Map<string, { configSchema?: Record<string, unknown> }>();
  for (const integration of getAllIntegrations())
    if ((manifest.integrations ?? []).some((component) => component.id === integration.id))
      integrations.set(integration.id, {
        configSchema: integration.manifest.configSchema as Record<string, unknown> | undefined,
      });
  return { services, integrations };
}

/**
 * One request applies several services, and a maintenance key names one job:
 * each service gets a key derived from the request's, so a retry with the
 * same key finds the same jobs.
 */
function serviceApplyKey(idempotencyKey: string, serviceId: string): string {
  return `extension-settings-${createHash("sha256").update(`${idempotencyKey}\0${serviceId}`).digest("hex").slice(0, 40)}`;
}

class ExtensionInstallRequestError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 = 400,
    readonly code?: ExtensionRefusalCode,
  ) {
    super(message);
  }
}

/** A refusal's answer: a stable code where there is one, and the reason. */
interface RefusalBody {
  code?: string;
  error: string;
}

/**
 * The answer to a failed resolution or review. Refusals the platform raises
 * deliberately carry their code and their reason: the extension's id, its
 * names, its repository's or archive's validation problems and the
 * catalogue's verdict, all of which these administrator-only routes may show.
 * Anything else is unexpected and stays the generic text.
 */
function installFailure(
  request: FastifyRequest,
  error: unknown,
  fallback: string,
): { statusCode: 400 | 404; body: RefusalBody } {
  request.log.warn({ errorClass: safeErrorClass(error) }, fallback);
  if (error instanceof ExtensionInstallRequestError)
    return {
      statusCode: error.statusCode,
      body: { ...(error.code ? { code: error.code } : {}), error: error.message },
    };
  if (error instanceof ExtensionPreflightError)
    return { statusCode: 400, body: { code: error.code, error: error.message } };
  return {
    statusCode: 400,
    body: { error: error instanceof ExtensionStoreError ? error.message : fallback },
  };
}

/**
 * Admission asks the revocation feed on every request; the store's lists
 * accept a copy up to an hour old. Either way the stored copy denies when the
 * feed cannot be read.
 */
const ADMISSION_READ = { maxAgeMs: 0 };

function assertAdmission(entry: ExtensionCatalogEntry, kill: KillSwitch): void {
  if (kill.unverified)
    throw new ExtensionInstallRequestError(
      REVOCATION_UNVERIFIED_MESSAGE,
      400,
      "EXTENSION_REVOCATION_UNVERIFIED",
    );
  if (kill.removed.has(entry.id))
    throw new ExtensionInstallRequestError("Extension delisted", 400, "EXTENSION_REVOKED");
  if (criticalAdvisoryFor(kill, entry.id, entry.version))
    throw new ExtensionInstallRequestError("Extension flagged critical", 400, "EXTENSION_REVOKED");
  if (!isExtensionCompatible(entry))
    throw new ExtensionInstallRequestError(
      "Extension requires a newer platform version",
      400,
      "EXTENSION_PLATFORM_UNSUPPORTED",
    );
}

/**
 * The refusal of values their target fields refuse, as every route that
 * takes extension settings answers it: each key with its reason, never the
 * value.
 */
function settingValueRefusal(
  manifest: coreServices.ExtensionManifest,
  values: Record<string, string>,
  services: ReadonlyMap<string, coreServices.ServiceManifest>,
  integrations: ReadonlyMap<string, { configSchema?: Record<string, unknown> }>,
): RefusalBody | null {
  const problems = extensionSettingValueProblems(manifest, values, services, integrations);
  return problems.length > 0
    ? {
        code: "INVALID_EXTENSION_SETTING",
        error: problems.map(({ key, reason }) => `Setting "${key}": ${reason}`).join("; "),
      }
    : null;
}

/**
 * Why the values entered for an extension cannot be accepted: a key its
 * manifest does not declare, a generated one, or a value over its size limit.
 */
function settingsInputProblem(
  manifest: coreServices.ExtensionManifest,
  values: Record<string, string>,
): string | null {
  const entries = new Map((manifest.config ?? []).map((entry) => [entry.key, entry]));
  for (const [key, value] of Object.entries(values)) {
    const entry = entries.get(key);
    if (!entry) return `Extension "${manifest.id}" has no setting "${key}"`;
    if (entry.generated === true)
      return `Setting "${key}" is generated by the platform and cannot be set`;
    const limit =
      entry.secret === true
        ? EXTENSION_SECRET_SETTING_VALUE_MAX_LENGTH
        : EXTENSION_SETTING_VALUE_MAX_LENGTH;
    if (value.length > limit) return `Setting "${key}" may hold at most ${limit} characters`;
  }
  return null;
}

/** The values entered, without empty ones: an empty value means "not set", as in the settings route. */
function enteredSettings(values: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(values ?? {}).filter(([, value]) => value !== ""));
}

type Review = Awaited<ReturnType<typeof reviewExtensionInstallRequest>>;

/**
 * Why a reviewed install or update cannot be queued: problems of the review,
 * a confirmation of another snapshot, a value that cannot be accepted or
 * that its target field refuses, or a required value that is missing.
 */
function reviewRefusal(
  { preview, targets }: Review,
  confirmation: string,
  manifest: coreServices.ExtensionManifest,
  values: Record<string, string>,
): RefusalBody | null {
  if (preview.problems.length > 0)
    return { code: "EXTENSION_REVIEW_PROBLEMS", error: preview.problems.join("; ") };
  if (confirmation !== preview.confirmation)
    return {
      code: "EXTENSION_REVIEW_STALE",
      error: "This extension needs a fresh review and explicit confirmation",
    };
  const inputProblem = settingsInputProblem(manifest, values);
  if (inputProblem) return { error: inputProblem };
  const valueRefusal = settingValueRefusal(
    manifest,
    values,
    targets.services,
    targets.integrations,
  );
  if (valueRefusal) return valueRefusal;
  const missing = preview.settings
    .filter((setting) => setting.required && !setting.hasValue && !values[setting.key])
    .map((setting) => setting.key);
  return missing.length > 0
    ? { error: `Required settings are missing: ${missing.join(", ")}` }
    : null;
}

/** The grants a review approves, per service, for the audit row. */
function approvedGrantIds(preview: Review["preview"]) {
  return Object.fromEntries(
    preview.services.map((service) => [service.id, service.grants.map((grant) => grant.id)]),
  );
}

function catalogSource(entry: ExtensionCatalogEntry) {
  if (!entry.catalogUrl)
    throw new ExtensionInstallRequestError("The catalog source is missing. Refresh the catalog.");
  const catalogUrl = normalizeExtensionLocator(entry.catalogUrl);
  return {
    sourceUrl: entry.manifest ? normalizeExtensionLocator(entry.manifest) : catalogUrl,
    catalogUrl,
  };
}

async function resolveInstallRequest(body: AdminExtensionPreviewRequest): Promise<{
  manifest: coreServices.ExtensionManifest;
  sourceUrl?: string;
  catalogUrl?: string;
  sourceTrust: "verified" | "community";
  catalogChangelog?: string;
}> {
  if (body.id) {
    const kill = await getKillSwitch(ADMISSION_READ);
    const entry = await getExtensionCatalogEntry(body.id);
    if (!entry) throw new ExtensionInstallRequestError("Extension not found", 404);
    assertAdmission(entry, kill);
    return {
      manifest: await resolveExtensionManifest(entry),
      ...catalogSource(entry),
      sourceTrust: entry.trust === "verified" ? "verified" : "community",
      ...(entry.changelog ? { catalogChangelog: entry.changelog } : {}),
    };
  }
  if (body.manifestUrl) {
    const sourceUrl = normalizeExtensionLocator(body.manifestUrl);
    const manifest = await resolveDirectExtensionManifest(sourceUrl);
    // The validated identity, never a selector sentinel or supplied trust, owns denial.
    assertAdmission(
      {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        minPlatform: manifest.platform,
        minWebPlatform: manifest.webPlatform,
      },
      await getKillSwitch(ADMISSION_READ),
    );
    return { manifest, sourceUrl, sourceTrust: "community" };
  }
  throw new ExtensionInstallRequestError("Either `id` or `manifestUrl` is required");
}

function componentCounts(entry: ExtensionCatalogEntry): { services: number; integrations: number } {
  return {
    services: entry.services?.length ?? 0,
    integrations: entry.integrations?.length ?? 0,
  };
}

export type ExtensionStatus = "verified" | "community" | "revoked" | "stale-revocation-data";

/**
 * Revocation outranks trust: a revoked extension is revoked whatever tier it
 * came from. When the deny-only feed could not be refreshed the entry is
 * reported as `stale-revocation-data` rather than silently as clean, so an
 * administrator can tell "not revoked" from "not checked". An advisory that
 * covers the installed version revokes the entry too, even when the version the
 * catalog now offers is outside it.
 */
function extensionStatus(
  entry: ExtensionCatalogEntry,
  kill: KillSwitch,
  installedVersion: string | undefined,
): ExtensionStatus {
  if (
    kill.removed.has(entry.id) ||
    criticalAdvisoryFor(kill, entry.id, entry.version) ||
    (installedVersion !== undefined && criticalAdvisoryFor(kill, entry.id, installedVersion))
  )
    return "revoked";
  if (kill.stale) return "stale-revocation-data";
  return entry.trust === "verified" ? "verified" : "community";
}

export async function adminExtensionsRoute(app: FastifyInstance): Promise<void> {
  declareRouteAuth(app, "admin");

  app.addHook("onRequest", async (request, _reply) => {
    request.adminSession = await requireAdmin(request);
  });

  // GET /admin/extensions/catalog
  registerExtensionAdminRoute(app, "listAdminExtensionCatalog", async (request, reply) => {
    const { q, category, trust, type, sort = "az" } = request.query;
    let entries: ExtensionCatalogEntry[];
    let kill: KillSwitch;
    let catalogSource: Awaited<ReturnType<typeof getCatalogListing>>["catalogSource"];
    try {
      ({ entries, kill, catalogSource } = await getCatalogListing());
    } catch (error) {
      // No catalogue could be read (offline, say): the store says so, while
      // the installed list, which does not need one, still answers. A fault of
      // the store itself stays a server error.
      if (error instanceof ExtensionStoreError && error.category === "catalog_acquisition_failed") {
        request.log.warn({ errorClass: safeErrorClass(error) }, "Extension catalog unavailable");
        return reply.status(400).send({
          code: "EXTENSION_CATALOG_UNAVAILABLE",
          error: error.message,
        });
      }
      throw error;
    }
    const installed = await listInstalledExtensions();
    const installedMap = new Map(installed.map((i) => [i.id, i]));
    const policy = await readExtensionPolicy();
    const optIns = new Set(policy.prereleaseOptIn);

    if (q) {
      const lq = q.toLowerCase();
      entries = entries.filter(
        (e) =>
          e.name.toLowerCase().includes(lq) ||
          (e.summary ?? "").toLowerCase().includes(lq) ||
          (e.author ?? "").toLowerCase().includes(lq) ||
          (e.tags ?? []).some((t) => t.toLowerCase().includes(lq)),
      );
    }
    if (category) entries = entries.filter((e) => (e.categories ?? []).includes(category));
    if (trust) entries = entries.filter((e) => e.trust === trust);
    if (type === "service") entries = entries.filter((e) => (e.services?.length ?? 0) > 0);
    if (type === "integration") entries = entries.filter((e) => (e.integrations?.length ?? 0) > 0);

    entries = entries.slice().sort((a, b) => {
      if (sort === "newest" || sort === "updated") {
        return new Date(b.lastUpdated ?? 0).getTime() - new Date(a.lastUpdated ?? 0).getTime();
      }
      return a.name.localeCompare(b.name);
    });

    return {
      entries: entries.map(({ catalogUrl: _catalogUrl, ...e }) => {
        const inst = installedMap.get(e.id);
        return {
          ...e,
          components: componentCounts(e),
          compatible: isExtensionCompatible(e),
          platformVersion: PLATFORM_VERSION,
          installed: !!inst,
          installedVersion: inst?.installedVersion ?? null,
          // Only a newer semantic version is an update: an unknown or unreadable
          // version is none, and an older one is never offered as an update.
          hasUpdate: !!inst && hasNewerVersion(e.version, inst.installedVersion) === true,
          removed: kill.removed.has(e.id) ? kill.removed.get(e.id) : null,
          critical: criticalAdvisoryFor(kill, e.id, e.version) ?? null,
          installedCritical: inst
            ? (criticalAdvisoryFor(kill, e.id, inst.installedVersion) ?? null)
            : null,
          // `verified` | `community` | `revoked` | `stale-revocation-data` are
          // distinct states. "We could not check" must never render as "clean".
          status: extensionStatus(e, kill, inst?.installedVersion),
          prerelease: e.prerelease === true,
          showPrereleases: optIns.has(e.id),
          changelog: e.changelog ?? null,
        };
      }),
      total: entries.length,
      revocationDataStale: kill.stale,
      revocationCheckedAt:
        typeof kill.checkedAtMs === "number" ? new Date(kill.checkedAtMs).toISOString() : null,
      revocationCheckEnabled: policy.revocationCheck,
      catalogSource,
    };
  });

  // GET /admin/extensions/catalog/:id
  registerExtensionAdminRoute(app, "getAdminExtensionCatalogEntry", async (request, reply) => {
    const entry = await getExtensionCatalogEntry(request.params.id);
    if (!entry) return reply.status(404).send({ error: "Not found" });
    const kill = await getKillSwitch();

    let components: { kind: string; id: string }[] = [];
    try {
      const manifest = await resolveExtensionManifest(entry);
      components = coreServices.extensionComponentSummary(manifest);
    } catch (err) {
      request.log.warn(
        { errorClass: safeErrorClass(err) },
        "failed to resolve extension manifest for detail",
      );
    }

    const { catalogUrl: _catalogUrl, ...detail } = entry;
    return {
      ...detail,
      componentList: components,
      compatible: isExtensionCompatible(entry),
      platformVersion: PLATFORM_VERSION,
      removed: kill.removed.get(entry.id) ?? null,
      critical: criticalAdvisoryFor(kill, entry.id, entry.version) ?? null,
    };
  });

  // GET /admin/extensions/installed
  registerExtensionAdminRoute(app, "listAdminInstalledExtensions", async (request) => {
    const installed = await listInstalledExtensions();
    let registry: ReturnType<typeof getServiceRegistry> | null = null;
    try {
      registry = getServiceRegistry();
    } catch {
      registry = null;
    }
    // Catalog availability must not hide authoritative local inventory/removal.
    // Keep DB reads and output validation outside this optional enrichment boundary.
    let catalog: SelectedCatalogEntry[] | undefined;
    let kill: KillSwitch | undefined;
    try {
      catalog = await getExtensionCatalog();
      kill = await getKillSwitch();
    } catch (error) {
      request.log.warn(
        { errorClass: safeErrorClass(error) },
        "Installed extension update comparison unavailable",
      );
    }
    const catalogMap = new Map(catalog?.map((e) => [e.id, e]));
    const states = await installedExtensionStates(installed);
    const optIns = new Set((await readExtensionPolicy()).prereleaseOptIn);

    return {
      extensions: installed.map((ext) => {
        const entry = catalogMap.get(ext.id);
        const state = states.get(ext.id);
        const components = ext.components.map((c) => {
          if (c.kind === "service" && registry) {
            const svc = registry.get(c.componentId);
            if (svc) {
              return {
                ...c,
                enabled: svc.enabled,
                securityRating: computeServiceSecurityRating(
                  svc.manifest,
                  describeGrants(svc.manifest).filter((grant) =>
                    svc.extension?.approvedGrants.includes(grant.id),
                  ),
                ),
              };
            }
          }
          return c;
        });
        return {
          id: ext.id,
          name: ext.name,
          sourceTrust: ext.sourceTrust,
          installedVersion: ext.installedVersion,
          sourceUrl: ext.sourceUrl,
          installedAt: ext.installedAt.toISOString(),
          updatedAt: ext.updatedAt.toISOString(),
          components,
          // null when either version is unknown or not a semantic version.
          hasUpdate: hasNewerVersion(entry?.version, ext.installedVersion),
          latestVersion: entry?.version ?? null,
          // The advisory that covers the version this instance runs, whatever
          // version the catalog offers now.
          critical: kill ? (criticalAdvisoryFor(kill, ext.id, ext.installedVersion) ?? null) : null,
          enabled: ext.enabled,
          disabledReason: state?.disabledReason ?? null,
          advisoryKey: state?.advisoryKey ?? null,
          advisoryAcknowledged: state?.advisoryAcknowledged ?? false,
          pendingErasures: state?.pendingErasures ?? 0,
          showPrereleases: optIns.has(ext.id),
          prereleaseAvailable: entry?.prereleaseAvailable ?? false,
          changelog: entry?.changelog ?? null,
          hasSettings: ((ext.manifest as { config?: unknown[] } | null)?.config?.length ?? 0) > 0,
        };
      }),
    };
  });

  // POST /admin/extensions/install-preview — resolve and inspect the exact
  // community service snapshots without publishing or starting them.
  registerExtensionAdminRoute(
    app,
    "previewAdminExtensionInstall",
    async (request, reply) => {
      try {
        const resolved = await resolveInstallRequest(request.body ?? {});
        return (await reviewExtensionInstallRequest(resolved)).preview;
      } catch (error) {
        const failure = installFailure(request, error, "Unable to preview extension installation");
        return reply.status(failure.statusCode).send(failure.body);
      }
    },
    { beforeValidation: extensionPreviewLimit.preHandler() },
  );

  // POST /admin/extensions/install — by catalog id or by direct manifest URL.
  registerExtensionAdminRoute(
    app,
    "installAdminExtension",
    async (request, reply) => {
      const body = request.body;
      const adminSession = getAdminSession(request);
      let resolved: Awaited<ReturnType<typeof resolveInstallRequest>>;
      let review: Review;
      try {
        resolved = await resolveInstallRequest(body);
        // The review again, from the same inputs: it names the required
        // settings, and a confirmation of another snapshot is refused here.
        review = await reviewExtensionInstallRequest(resolved);
      } catch (error) {
        const failure = installFailure(request, error, "Unable to resolve extension installation");
        return reply.status(failure.statusCode).send(failure.body);
      }

      const { manifest, sourceUrl, sourceTrust } = resolved;
      const { preview } = review;
      const values = enteredSettings(body.settings);
      const refusal = reviewRefusal(review, body.confirmation, manifest, values);
      if (refusal) return reply.status(400).send(refusal);
      const busy = await activeJobRefusal(manifest.id);
      if (busy) return reply.status(busy.status).send(busy.body);

      const jobId = await jobRunner.enqueue(
        "extension.install",
        normalizeExtensionInstallPayload({
          manifest,
          sourceUrl,
          catalogUrl: resolved.catalogUrl,
          sourceTrust,
          actorId: adminSession.user.id,
          confirmation: body.confirmation,
          // Secret values travel sealed for their row; only the job opens them.
          settings: sealExtensionSettings(manifest, values),
        }),
        adminSession.user.id,
      );

      await writeAuditLog({
        actorId: adminSession.user.id,
        action: "extension.install",
        targetId: manifest.id,
        details: {
          version: manifest.version,
          sourceTrust,
          sourceUrl: sourceUrl ? summarizeExternalUrl(sourceUrl) : undefined,
          jobId,
          grants: approvedGrantIds(preview),
          settingKeys: Object.keys(values).sort(),
        },
        request,
      });

      reply.status(202);
      return { jobId };
    },
    { beforeValidation: storeInstallLimit.preHandler() },
  );

  // POST /admin/extensions/:id/update — re-pin to the catalog's current version.
  // Without a confirmation there is no review here: the job inspects the
  // repositories anyway, and refuses an update that asks for anything new.
  // With one, the update is checked against the review it confirms, as an
  // install is, and the audit row names the grants it approves.
  registerExtensionAdminRoute(
    app,
    "updateAdminExtension",
    async (request, reply) => {
      const { id } = request.params;
      const adminSession = getAdminSession(request);
      if (!(await installedExtensionManifest(id)))
        return reply.status(404).send({ error: "Extension is not installed" });
      const busy = await activeJobRefusal(id);
      if (busy) return reply.status(busy.status).send(busy.body);
      // The update's backup needs the backup store.
      if (request.body?.backup !== false) {
        const holder = await backupStoreHolder();
        if (holder) return reply.status(409).send(holder);
      }
      let resolved: Awaited<ReturnType<typeof resolveInstallRequest>>;
      try {
        const entry = await getExtensionCatalogEntry(id);
        if (!entry) {
          return reply.status(400).send({ error: "Extension is not in any catalog source" });
        }
        assertAdmission(entry, await getKillSwitch(ADMISSION_READ));
        resolved = {
          manifest: await resolveExtensionManifest(entry),
          ...catalogSource(entry),
          sourceTrust: entry.trust === "verified" ? "verified" : "community",
          ...(entry.changelog ? { catalogChangelog: entry.changelog } : {}),
        };
      } catch (error) {
        const failure = installFailure(request, error, "Unable to resolve extension update");
        return reply.status(failure.statusCode).send(failure.body);
      }
      const { manifest, sourceUrl, sourceTrust } = resolved;
      const body = request.body ?? {};
      const values = enteredSettings(body.settings);
      let grants: Record<string, string[]> | undefined;
      if (body.confirmation === undefined) {
        const inputProblem = settingsInputProblem(manifest, values);
        if (inputProblem) return reply.status(400).send({ error: inputProblem });
      }
      // Entered values are checked against the fields they go to before the
      // job is queued, so a refused value is never typed for nothing; that
      // needs the inspected manifests. Without a confirmation and without
      // values, the job inspects the repositories itself.
      if (body.confirmation !== undefined || Object.keys(values).length > 0) {
        let review: Review;
        try {
          review = await reviewExtensionInstallRequest(resolved);
        } catch (error) {
          const failure = installFailure(request, error, "Unable to review extension update");
          return reply.status(failure.statusCode).send(failure.body);
        }
        if (body.confirmation === undefined) {
          const valueRefusal = settingValueRefusal(
            manifest,
            values,
            review.targets.services,
            review.targets.integrations,
          );
          if (valueRefusal) return reply.status(400).send(valueRefusal);
        } else {
          const refusal = reviewRefusal(review, body.confirmation, manifest, values);
          if (refusal) return reply.status(400).send(refusal);
          grants = approvedGrantIds(review.preview);
        }
      }

      const jobId = await jobRunner.enqueue(
        "extension.install",
        normalizeExtensionInstallPayload({
          manifest,
          sourceUrl,
          catalogUrl: resolved.catalogUrl,
          sourceTrust,
          actorId: adminSession.user.id,
          ...(body.confirmation === undefined ? {} : { confirmation: body.confirmation }),
          settings: sealExtensionSettings(manifest, values),
          ...(body.backup === undefined ? {} : { backup: body.backup }),
        }),
        adminSession.user.id,
      );

      await writeAuditLog({
        actorId: adminSession.user.id,
        action: "extension.update",
        targetId: id,
        details: {
          version: manifest.version,
          jobId,
          ...(grants ? { grants } : {}),
          settingKeys: Object.keys(values).sort(),
          ...(body.backup === undefined ? {} : { backup: body.backup }),
        },
        request,
      });

      reply.status(202);
      return { jobId };
    },
    { beforeValidation: storeInstallLimit.preHandler() },
  );

  // DELETE /admin/extensions/:id — uninstall, keeping or removing the data.
  registerExtensionAdminRoute(
    app,
    "removeAdminExtension",
    async (request, reply) => {
      const { id } = request.params;
      const { data } = request.body;
      const adminSession = getAdminSession(request);
      const refused = await admitRemove(id, data);
      if (refused) return reply.status(refused.status).send(refused.body);

      const jobId = await jobRunner.enqueue(
        "extension.remove",
        { id, actorId: adminSession.user.id, data },
        adminSession.user.id,
      );

      await writeAuditLog({
        actorId: adminSession.user.id,
        action: "extension.remove",
        targetId: id,
        details: { jobId, data },
        request,
      });

      reply.status(202);
      return { jobId };
    },
    { beforeValidation: storeInstallLimit.preHandler() },
  );

  // POST /admin/extensions/:id/enable — an extension under a security advisory
  // only with an acknowledgement of that very advisory.
  registerExtensionAdminRoute(
    app,
    "enableAdminExtension",
    async (request, reply) => {
      const { id } = request.params;
      const adminSession = getAdminSession(request);
      const admitted = await admitEnable(id, request.body?.acknowledgeAdvisory);
      if ("refusal" in admitted)
        return reply.status(admitted.refusal.status).send(admitted.refusal.body);
      const { acknowledgedAdvisoryKey } = admitted;

      const jobId = await jobRunner.enqueue(
        "extension.enable",
        {
          id,
          actorId: adminSession.user.id,
          ...(acknowledgedAdvisoryKey ? { acknowledgedAdvisoryKey } : {}),
        },
        adminSession.user.id,
      );

      await writeAuditLog({
        actorId: adminSession.user.id,
        action: "extension.enable",
        targetId: id,
        details: {
          jobId,
          ...(acknowledgedAdvisoryKey ? { advisoryKey: acknowledgedAdvisoryKey } : {}),
        },
        request,
      });

      reply.status(202);
      return { jobId };
    },
    { beforeValidation: storeInstallLimit.preHandler() },
  );

  // POST /admin/extensions/:id/disable
  registerExtensionAdminRoute(
    app,
    "disableAdminExtension",
    async (request, reply) => {
      const { id } = request.params;
      const adminSession = getAdminSession(request);
      const refused = await admitDisable(id);
      if (refused) return reply.status(refused.status).send(refused.body);

      const jobId = await jobRunner.enqueue(
        "extension.disable",
        { id, actorId: adminSession.user.id, reason: "admin" },
        adminSession.user.id,
      );

      await writeAuditLog({
        actorId: adminSession.user.id,
        action: "extension.disable",
        targetId: id,
        details: { jobId, reason: "admin" },
        request,
      });

      reply.status(202);
      return { jobId };
    },
    { beforeValidation: storeInstallLimit.preHandler() },
  );

  // POST /admin/extensions/:id/purge — the data a keep-data uninstall left.
  registerExtensionAdminRoute(
    app,
    "purgeAdminExtension",
    async (request, reply) => {
      const { id } = request.params;
      const adminSession = getAdminSession(request);
      const refused = await admitPurge(id);
      if (refused) return reply.status(refused.status).send(refused.body);

      const jobId = await jobRunner.enqueue(
        "extension.purge",
        { id, actorId: adminSession.user.id },
        adminSession.user.id,
      );

      await writeAuditLog({
        actorId: adminSession.user.id,
        action: "extension.purge",
        targetId: id,
        details: { jobId },
        request,
      });

      reply.status(202);
      return { jobId };
    },
    { beforeValidation: storeInstallLimit.preHandler() },
  );

  // GET /admin/extensions/retained
  registerExtensionAdminRoute(app, "listAdminRetainedExtensions", async () => {
    // Loaded on use: the lifecycle jobs pull in the installer and its runtime.
    const { retainedExtensionIds } = await import("../services/extension-lifecycle");
    return {
      retained: (await retainedExtensionIds()).map((extensionId) => ({ extensionId })),
    };
  });

  // PUT /admin/extensions/:id/prereleases — also for an extension not installed
  // yet, so its pre-release can be installed.
  registerExtensionAdminRoute(app, "setAdminExtensionPrereleases", async (request, reply) => {
    const { id } = request.params;
    const { show } = request.body;
    const adminSession = getAdminSession(request);
    try {
      await setPrereleaseOptIn(id, show, adminSession.user.id);
    } catch (error) {
      // The setting refuses an id that is not a component id. Its error class
      // is matched by name: the settings writer is loaded only when it writes.
      if (error instanceof Error && error.name === "SettingValueError")
        return reply.status(400).send({ error: `"${id}" is not a valid extension id` });
      throw error;
    }
    await writeAuditLog({
      actorId: adminSession.user.id,
      action: "extension.prereleases.set",
      targetId: id,
      details: { show },
      request,
    });
    return { ok: true };
  });

  // GET /admin/extensions/:id/settings — the extension's config[] entries, with
  // the stored value of each non-secret one.
  registerExtensionAdminRoute(app, "getAdminExtensionSettings", async (request, reply) => {
    const manifest = await installedExtensionManifest(request.params.id);
    if (!manifest) return reply.status(404).send({ error: "Extension is not installed" });
    const rows = new Map(
      (await readExtensionSettingRows(manifest.id)).map((row) => [row.key, row]),
    );
    const { services, integrations } = await settingComponents(manifest);
    const attentions = new Map(
      [...rows.values()].flatMap((row) => {
        const attention = storedSettingAttention(manifest, row, services, integrations);
        return attention ? [[row.key, attention] as const] : [];
      }),
    );
    // A value stored in the wrong form for its entry counts as absent.
    const usable = [...rows.keys()].filter(
      (key) => attentions.get(key)?.code !== "value-must-be-entered-again",
    );
    return {
      settings: describeExtensionSettings(manifest, services, integrations, new Set(usable)).map(
        (setting) => {
          const row = rows.get(setting.key);
          const value = setting.secret ? null : row?.value;
          const attention = attentions.get(setting.key);
          return {
            ...setting,
            ...(typeof value === "string" ? { value } : {}),
            ...(attention ? { attention } : {}),
          };
        },
      ),
    };
  });

  // PUT /admin/extensions/:id/settings — store values, then apply every
  // enabled service a changed value reaches and reload integrations it reaches.
  registerExtensionAdminRoute(app, "updateAdminExtensionSettings", async (request, reply) => {
    const manifest = await installedExtensionManifest(request.params.id);
    if (!manifest) return reply.status(404).send({ error: "Extension is not installed" });
    const idempotencyKey = parseDirectOpsIdempotency(
      request.headers[DIRECT_OPS_IDEMPOTENCY_HEADER],
    );
    const { values } = request.body;
    const entries = new Map((manifest.config ?? []).map((entry) => [entry.key, entry]));
    for (const [key, value] of Object.entries(values)) {
      const entry = entries.get(key);
      if (!entry)
        return reply
          .status(400)
          .send({ error: `Extension "${manifest.id}" has no setting "${key}"` });
      if (entry.generated === true)
        return reply
          .status(409)
          .send({ error: `Setting "${key}" is generated by the platform and cannot be set` });
      const limit =
        entry.secret === true
          ? EXTENSION_SECRET_SETTING_VALUE_MAX_LENGTH
          : EXTENSION_SETTING_VALUE_MAX_LENGTH;
      if (value.length > limit)
        return reply
          .status(400)
          .send({ error: `Setting "${key}" may hold at most ${limit} characters` });
    }
    const { services, integrations } = await settingComponents(manifest);
    const valueRefusal = settingValueRefusal(manifest, values, services, integrations);
    if (valueRefusal) return reply.status(400).send(valueRefusal);
    const adminSession = getAdminSession(request);
    const actorId = adminSession.user.id;
    const keys = Object.keys(values).sort();
    const registry = getServiceRegistry();
    const affected = new Set<string>();
    let reloadIntegrations = false;
    for (const key of keys) {
      for (const target of entries.get(key)?.targets ?? []) {
        if ("capability" in target) {
          for (const [consumerId, consumed] of Object.entries(
            coreServices.PLATFORM_CAPABILITY_CONSUMERS,
          ))
            if (consumed.includes(target.capability)) affected.add(consumerId);
        } else if (target.component.startsWith("service:")) {
          affected.add(target.component.slice("service:".length));
        } else {
          reloadIntegrations = true;
        }
      }
    }
    const applied = [...affected].sort().filter((id) => registry.get(id)?.enabled === true);
    // The key is bound to the values: the audit row and every job of the
    // request carry their keyed digest, so a retry finds the first attempt and
    // a reuse with other values is refused before anything is stored. The
    // request's lock makes a concurrent attempt with the same key wait for
    // this one and then find it. Every step runs on the lock's transaction.
    const digest = extensionSettingsRequestDigest(manifest.id, values);
    const intent = (serviceId: string) => ({ service: serviceId, request: digest });
    try {
      // A retry of a recorded request returns its jobs, even while an update
      // is open. A new one is checked before the request's transaction opens,
      // since the check asks the agent.
      if (
        applied.length > 0 &&
        !(await findRecordedExtensionSettingsRequest(actorId, idempotencyKey, digest))
      )
        await refuseWhileUpdateOpen("service.apply", {}, actorId);
      const jobIds = await withExtensionSettingsRequestLock(actorId, idempotencyKey, async (tx) => {
        let earlier = await findRecordedExtensionSettingsRequest(
          actorId,
          idempotencyKey,
          digest,
          tx,
        );
        for (const serviceId of applied)
          if (
            await lookupMaintenanceJob(
              "service.apply",
              intent(serviceId),
              actorId,
              serviceApplyKey(idempotencyKey, serviceId),
              tx,
            )
          )
            earlier = true;
        const earlierReload = reloadIntegrations
          ? await findExtensionSettingsReload(actorId, idempotencyKey, digest, tx)
          : null;
        if (!earlier && !earlierReload) {
          // An empty value clears an optional entry; a required one was refused above.
          const entered = Object.fromEntries(
            Object.entries(values).filter(([, value]) => value !== ""),
          );
          const cleared = Object.keys(values).filter((key) => values[key] === "");
          await saveExtensionSettings(
            manifest,
            sealExtensionSettings(manifest, entered),
            cleared,
            tx,
          );
          await writeAuditLog(
            {
              actorId,
              action: "extension.settings.update",
              targetId: manifest.id,
              details: { keys, ...extensionSettingsRequestRecord(idempotencyKey, digest) },
              request,
            },
            tx,
          );
        }
        const queued: string[] = [];
        for (const serviceId of applied)
          queued.push(
            await jobRunner.enqueueMaintenance(
              "service.apply",
              { service: serviceId },
              actorId,
              serviceApplyKey(idempotencyKey, serviceId),
              intent(serviceId),
              tx,
            ),
          );
        if (reloadIntegrations)
          queued.push(
            earlierReload ??
              (await jobRunner.enqueue(
                "integration.reload",
                extensionSettingsReloadPayload(actorId, idempotencyKey, digest),
                actorId,
                tx,
              )),
          );
        return queued;
      });
      jobRunner.wake();
      reply.status(202);
      return { jobIds };
    } catch (error) {
      if (
        error instanceof ExtensionSettingsRequestBusy ||
        error instanceof UpdateOpenConflict ||
        error instanceof UpdateOpenUnknown
      )
        return reply.status(409).send({ error: error.message });
      if (
        error instanceof MaintenanceRequestConflict ||
        error instanceof ExtensionSettingsRequestConflict
      )
        return reply.status(409).send({
          code: "IDEMPOTENCY_KEY_REUSED",
          error: "Idempotency-Key belongs to a settings request with other values",
        });
      throw error;
    }
  });

  // GET /admin/extensions/sources
  registerExtensionAdminRoute(app, "listAdminExtensionSources", async () => {
    return { sources: await listExtensionSources() };
  });

  // POST /admin/extensions/sources
  registerExtensionAdminRoute(app, "addAdminExtensionSource", async (request, reply) => {
    const { url, label } = request.body ?? {};
    if (!url) return reply.status(400).send({ error: "url is required" });
    if (!label) return reply.status(400).send({ error: "label is required" });
    const adminSession = getAdminSession(request);
    try {
      await addExtensionSource(url, label);
    } catch (err) {
      const failure = installFailure(request, err, "Unable to add extension source");
      return reply.status(failure.statusCode).send(failure.body);
    }
    await writeAuditLog({
      actorId: adminSession.user.id,
      action: "extension.source.add",
      details: { sourceUrl: summarizeExternalUrl(url), label },
      request,
    });
    return { ok: true };
  });

  // DELETE /admin/extensions/sources
  registerExtensionAdminRoute(app, "removeAdminExtensionSource", async (request, reply) => {
    const { url } = request.body ?? {};
    if (!url) return reply.status(400).send({ error: "url is required" });
    const adminSession = getAdminSession(request);
    await removeExtensionSource(url);
    await writeAuditLog({
      actorId: adminSession.user.id,
      action: "extension.source.remove",
      details: { sourceUrl: summarizeExternalUrl(url) },
      request,
    });
    return { ok: true };
  });

  // POST /admin/extensions/refresh-catalog
  registerExtensionAdminRoute(app, "refreshAdminExtensionCatalog", async (request) => {
    const adminSession = getAdminSession(request);
    const catalog = await getExtensionCatalogWithWarnings(true);
    await writeAuditLog({
      actorId: adminSession.user.id,
      action: "extension.catalog.refresh",
      details: { entriesLoaded: catalog.entries.length, entriesSkipped: catalog.warnings.length },
      request,
    });
    return { entries: catalog.entries.length, warnings: catalog.warnings };
  });
}
