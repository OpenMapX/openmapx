import { createHash } from "node:crypto";
import {
  EXTENSION_SECRET_SETTING_VALUE_MAX_LENGTH,
  EXTENSION_SETTING_VALUE_MAX_LENGTH,
} from "@openmapx/core/api-contracts";
import { services as coreServices } from "@openmapx/core/server";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  DIRECT_OPS_IDEMPOTENCY_HEADER,
  parseDirectOpsIdempotency,
} from "../services/direct-ops-idempotency";
import { installedExtensionStates } from "../services/extension-admin-state";
import { settingValueRefusal } from "../services/extension-admission";
import {
  hasNewerVersion,
  type SelectedCatalogEntry,
  setPrereleaseOptIn,
} from "../services/extension-catalog-select";
import { criticalAdvisoryFor } from "../services/extension-critical-advisory";
import { readExtensionPolicy } from "../services/extension-policy";
import {
  canActivateServices,
  EXTENSION_SERVICE_DISABLED,
} from "../services/extension-service-guard";
import {
  describeExtensionSettings,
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
  PLATFORM_VERSION,
  removeExtensionSource,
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

/**
 * The answer to a refused catalogue source. The store's own refusal says why;
 * anything else is unexpected and stays the generic text.
 */
function sourceFailure(request: FastifyRequest, error: unknown, fallback: string) {
  request.log.warn({ errorClass: safeErrorClass(error) }, fallback);
  return { error: error instanceof ExtensionStoreError ? error.message : fallback };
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

/**
 * The store, the installed inventory and each extension's settings. Previewing,
 * installing, updating, enabling, disabling, removing and purging an extension
 * are host commands (`openmapx extensions ...`), never requests to this API.
 */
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
          pendingErasures: state?.pendingErasures ?? 0,
          showPrereleases: optIns.has(ext.id),
          prereleaseAvailable: entry?.prereleaseAvailable ?? false,
          changelog: entry?.changelog ?? null,
          hasSettings: ((ext.manifest as { config?: unknown[] } | null)?.config?.length ?? 0) > 0,
        };
      }),
    };
  });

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
        await refuseWhileUpdateOpen("service.apply", actorId);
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
          if (applied.length && !(await canActivateServices(registry.list(), applied, tx)))
            return null;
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
      if (!jobIds) return reply.status(409).send({ error: EXTENSION_SERVICE_DISABLED });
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
      return reply.status(400).send(sourceFailure(request, err, "Unable to add extension source"));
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
