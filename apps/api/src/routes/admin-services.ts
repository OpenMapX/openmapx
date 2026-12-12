import { existsSync } from "node:fs";
import type { AuditAction } from "@openmapx/core/api-contracts";
import { SERVICE_RESOURCE_FIELDS } from "@openmapx/core/configuration-values";
import { BACKUP_LONG_JOB_TYPES } from "@openmapx/core/jobs";
import { trustedConfigurationPayloadSchema } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { isValidSecretKey } from "@openmapx/core/services/secret-key";
import { getSharedMobilityOperationsState } from "@openmapx/mobility-core/shared-mobility-orchestrator";
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  ActiveMaintenanceConflict,
  LONG_BACKUP_JOB_RUNNING,
} from "../services/active-maintenance-conflict";
import {
  assertValidBackupName,
  getServiceSelectionSummary,
  validateServiceSelectionForWrite,
} from "../services/admin-cli";
import { readCachedServicesStats } from "../services/agent-read-cache";
import { activeBackupInterruption } from "../services/backup-interruption";
import type { BackupInventory } from "../services/backup-inventory";
import {
  invalidateBackupInventory,
  readAdminBackupStatus,
  readBackupInventory,
} from "../services/backup-status";
import { backupStoreHolder } from "../services/backup-store-holder";
import {
  activeBackupTarget,
  NO_BACKUP_TARGET_MESSAGE,
  targetNotSetUp,
} from "../services/backup-targets/registry";
import {
  copiedNames,
  readOffHostStatus,
  readTargetView,
  type TargetView,
  targetCopies,
} from "../services/backup-targets/target-view";
import { inspectServiceConfiguration } from "../services/configuration-ownership-view";
import {
  DAWARICH_CREDENTIAL_MANAGED_CODE,
  DAWARICH_CREDENTIAL_MANAGED_ERROR,
  isProvisioningOwnedDawarichCredential,
} from "../services/dawarich/credential-policy.js";
import { hostControlConfigured, isSelfHostedDeployment } from "../services/deployment-mode";
import {
  createDirectAdminOpsKey,
  DIRECT_OPS_IDEMPOTENCY_HEADER,
  parseDirectOpsIdempotency,
} from "../services/direct-ops-idempotency";
import {
  EXTENSION_SETTING_MANAGED_CODE,
  managedCapabilityTokenFor,
  managedSettingFor,
  managedSettingsFor,
} from "../services/extension-settings";
import { jobRunner } from "../services/job-runner";
import {
  isManagedTransitCredential,
  isPlatformProvisionedCredential,
  managedServiceCredential,
  PLATFORM_CREDENTIAL_MANAGED_CODE,
  PLATFORM_CREDENTIAL_MANAGED_ERROR,
  TRANSIT_CREDENTIAL_MANAGED_CODE,
} from "../services/managed-service-credentials";
import { refuseWhileUpdateOpen } from "../services/open-update-guard";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "../services/ops-client";
import { osmExtractFor, readDataManagerDatasets } from "../services/osm-extract";
import { lookupMaintenanceJob } from "../services/retained-maintenance-job";
import { isSecretsConfigured, secretsKeyProblem } from "../services/secrets";
import { readServiceInventory, readServiceInventoryReading } from "../services/service-inventory";
import { getServiceRegistry } from "../services/service-registry";
import { listServiceSecrets } from "../services/service-secrets";
import { applyTrustedConfiguration } from "../services/trusted-config-operations";
import { writeAuditLog } from "../utils/audit-log";
import { dockerComposeLogSnapshot, dockerComposeLogs } from "../utils/docker-compose";
import { maskSecretConfigValues } from "../utils/mask-config.js";
import { serviceActionLimit, serviceLogDownloadLimit } from "../utils/rate-limit";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth.js";
import { getSecretFields, validateConfigBody } from "../utils/validate-config-body";
import { registerServiceAdminRoute } from "./admin-service-contract";

const { serviceConfigEnvPrefix } = coreServices;
const BULK_SERVICE_ACTIONS = new Set(["start", "stop", "restart", "update", "build"] as const);
/** The audit action each service action records, for one service or a bulk selection. */
const SERVICE_ACTION_AUDIT = {
  start: "service.start",
  stop: "service.stop",
  restart: "service.restart",
  apply: "service.apply",
  update: "service.update",
  build: "service.build",
} as const satisfies Record<string, AuditAction>;

function hasOnlyBodyKeys(body: unknown, allowed: ReadonlySet<string>): boolean {
  return (
    body === undefined ||
    (body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      Object.keys(body).every((key) => allowed.has(key)))
  );
}

const PROVIDER_TOKEN_MANAGED_ERROR =
  "The platform delivers this provider token from an extension's settings; it cannot be set or removed here.";

/**
 * The refusal of a service key an extension setting manages, or null. A
 * provider token a platform consumer holds is always refused: it exists only
 * as the projection of an extension setting.
 */
async function extensionManagedServiceKey(
  serviceId: string,
  key: string,
  credential: boolean,
): Promise<
  | { code: typeof EXTENSION_SETTING_MANAGED_CODE; extensionId: string; key: string }
  | { code: typeof PLATFORM_CREDENTIAL_MANAGED_CODE; error: string }
  | null
> {
  const managed =
    credential && key.startsWith(coreServices.CAPABILITY_SECRET_PREFIX)
      ? await managedCapabilityTokenFor(serviceId, key)
      : await managedSettingFor(`service:${serviceId}`, key);
  if (managed) return { code: EXTENSION_SETTING_MANAGED_CODE, ...managed };
  if (credential && key.startsWith(coreServices.CAPABILITY_SECRET_PREFIX))
    return { code: PLATFORM_CREDENTIAL_MANAGED_CODE, error: PROVIDER_TOKEN_MANAGED_ERROR };
  return null;
}

/**
 * Refuses a manual backup operation while a job holds the backup store, with
 * a 409 naming that job. Null when no such job is active.
 */
async function backupStoreConflict(reply: FastifyReply) {
  const holder = await backupStoreHolder();
  if (holder) reply.status(409);
  return holder;
}

/** Why a restore test of a backup that does not cover the whole instance is refused. */
const RESTORE_TEST_NEEDS_INSTANCE_BACKUP =
  "Only an instance backup holds the platform database a restore test loads";
/** Why a restore test is refused while an update is active: its maintenance needs the disk. */
const RESTORE_TEST_WAITS_FOR_UPDATE = "A restore test waits until the update has ended";
/**
 * Why a restore test is refused while a host command's test holds the lock.
 * The lock outlives a holder it cannot prove gone, so the way to clear it is named.
 */
const HOST_RESTORE_TEST_LOCK_HELD =
  "A restore test started from the host command line holds the restore-test lock. If no such command is running, 'openmapx control status' shows the lock and 'openmapx control clear --lock restore-test' removes it";

/** The 409 body while a copy or a restore test is queued or running: one long job at a time. */
async function longBackupJobConflict(): Promise<{ error: string; jobId: string } | null> {
  for (const type of BACKUP_LONG_JOB_TYPES) {
    const active = await jobRunner.findActive(type);
    if (active) return { error: LONG_BACKUP_JOB_RUNNING, jobId: active.id };
  }
  return null;
}

/** A delete body's locations: undefined for both, the list when valid, or null when malformed. */
function backupDeleteLocations(locations: unknown): Array<"local" | "target"> | undefined | null {
  if (locations === undefined) return undefined;
  if (
    !Array.isArray(locations) ||
    locations.length === 0 ||
    new Set(locations).size !== locations.length ||
    !locations.every((location) => location === "local" || location === "target")
  )
    return null;
  return locations as Array<"local" | "target">;
}

function presentBackupInventory(inventory: BackupInventory, target: TargetView | null) {
  const warnings =
    inventory.warningCount + inventory.backups.filter((backup) => backup.corrupt === true).length;
  const copied = copiedNames(target);
  return {
    backups: inventory.backups.map((backup) => ({
      name: backup.backupId,
      createdAt: backup.createdAt,
      ...(backup.expiresAt ? { expiresAt: backup.expiresAt } : {}),
      ...(backup.release !== undefined ? { release: backup.release } : {}),
      ...(backup.labels !== undefined
        ? { purpose: coreServices.backupPurposeOf(backup.labels), labels: backup.labels }
        : {}),
      ...(backup.scope !== undefined ? { scope: backup.scope } : {}),
      ...(backup.components !== undefined
        ? {
            components: backup.components.map((component) => ({
              kind: component.kind,
              ...(component.serviceId !== undefined ? { serviceId: component.serviceId } : {}),
              ...(component.volumeId !== undefined ? { volumeId: component.volumeId } : {}),
              sizeBytes: component.sizeBytes,
            })),
          }
        : {}),
      ...(backup.checks !== undefined ? { checks: backup.checks } : {}),
      ...(backup.foreign !== undefined ? { foreign: backup.foreign } : {}),
      ...(backup.incompatibleKeys !== undefined
        ? { incompatibleKeys: backup.incompatibleKeys }
        : {}),
      ...(backup.restorable !== undefined ? { restorable: backup.restorable } : {}),
      ...(backup.extensions !== undefined ? { extensions: backup.extensions } : {}),
      serviceCount: backup.serviceCount,
      volumeCount: backup.volumeCount,
      totalBytes: backup.totalBytes,
      ...(backup.corrupt === true ? { corrupt: true, corruptReason: backup.corruptReason } : {}),
      locations: copied.has(backup.backupId)
        ? (["local", "target"] as const)
        : (["local"] as const),
    })),
    warnings:
      warnings === 0
        ? []
        : [`${warnings} backup ${warnings === 1 ? "entry" : "entries"} could not be validated`],
    invalidEntryCount: warnings,
    root: "ops-agent-managed",
    importLeftovers: inventory.importLeftovers,
    retentionDays: inventory.retentionDays,
    target: targetCopies(target, inventory),
  };
}

/** A scope body's service ids, deduplicated, or null when it is not a non-empty list of names. */
function backupScopeServiceIds(scope: unknown): string[] | null {
  if (
    scope === null ||
    typeof scope !== "object" ||
    Array.isArray(scope) ||
    !hasOnlyBodyKeys(scope, new Set(["serviceIds"]))
  )
    return null;
  const serviceIds = (scope as { serviceIds?: unknown }).serviceIds;
  if (!Array.isArray(serviceIds) || serviceIds.length === 0) return null;
  const ids: string[] = [];
  for (const id of serviceIds) {
    if (typeof id !== "string" || id.trim().length === 0) return null;
    if (!ids.includes(id.trim())) ids.push(id.trim());
  }
  return ids;
}

function isServiceLogDownload(query: { download?: boolean | "true" | "false" }): boolean {
  return query.download === true || query.download === "true";
}

/** UTC `yyyymmddThhmmssZ`, the time part of a downloaded log's file name. */
function serviceLogTimestamp(at: Date): string {
  return at
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

export async function adminServicesRoute(app: FastifyInstance): Promise<void> {
  declareRouteAuth(app, "admin");

  app.addHook("onRequest", async (request, _reply) => {
    request.adminSession = await requireAdmin(request);
  });

  registerServiceAdminRoute(app, "getAdminSharedMobility", async () =>
    getSharedMobilityOperationsState(),
  );

  // GET /admin/services — list all services from registry with docker ps status
  registerServiceAdminRoute(app, "listAdminServices", async () => {
    return readServiceInventory();
  });

  registerServiceAdminRoute(app, "listAdminServicePresets", async (_req, reply) => {
    try {
      const loaded = getServiceRegistry().list();
      return {
        presets: Object.entries(coreServices.PRESETS).map(([id, rootIds]) => {
          const selection = coreServices.expandServiceSelection(loaded, rootIds);
          return {
            id,
            rootIds: [...rootIds],
            effectiveIds: [...selection.enabledIds],
            missingIds: selection.missingIds,
          };
        }),
      };
    } catch {
      return reply.code(503).send({ error: "Service registry not available" });
    }
  });

  // GET /admin/services/:id — single service detail
  registerServiceAdminRoute(app, "getAdminService", async (req, reply) => {
    let svc: ReturnType<ReturnType<typeof getServiceRegistry>["get"]>;
    try {
      svc = getServiceRegistry().get(req.params.id);
    } catch {
      reply.status(503);
      return { error: "Service registry not available" };
    }
    if (!svc) {
      reply.status(404);
      return { error: "Service not found" };
    }
    const inventory = await readServiceInventory();
    const observed = inventory.services.find((row) => row.id === svc.manifest.id);
    if (!observed) {
      reply.status(503);
      return { error: "Service registry changed; retry the request" };
    }
    return {
      ...svc,
      status: observed.status,
      health: observed.health,
      restartCount: observed.restartCount,
      startedAt: observed.startedAt,
      drift: observed.drift,
      actions: observed.actions,
      acquisition: inventory.acquisition,
    };
  });

  // GET /admin/services/:id/stats — the service's shared statistics sample
  registerServiceAdminRoute(app, "getAdminServiceStats", async (req, reply) => {
    let known: boolean;
    try {
      known = Boolean(getServiceRegistry().get(req.params.id));
    } catch {
      return reply.code(503).send({ error: "Service registry not available" });
    }
    if (!known) return reply.code(404).send({ error: "Service not found" });
    const stats = await readCachedServicesStats();
    if (!stats) return reply.code(503).send({ error: "Service statistics are not available" });
    const sample = stats.services.find((entry) => entry.serviceId === req.params.id);
    if (!sample) return reply.code(404).send({ error: "The service has no statistics" });
    return {
      cpuPercent: sample.cpuPercent,
      memoryBytes: sample.memoryBytes,
      memoryLimitBytes: sample.memoryLimitBytes,
      at: new Date(stats.at).toISOString(),
    };
  });

  // POST /admin/services/:id/action — start | stop | restart
  registerServiceAdminRoute(
    app,
    "runAdminServiceAction",
    async (req, reply) => {
      const { id } = req.params;
      const { action } = req.body;
      if (!["start", "stop", "restart", "apply"].includes(action)) {
        reply.status(400);
        return { error: "Invalid action — must be start | stop | restart | apply" };
      }
      const adminSession = getAdminSession(req),
        coreRestart =
          action === "restart" &&
          (coreServices.CORE_RESTART_SERVICE_IDS as readonly string[]).includes(id),
        type = coreRestart ? "service.core.restart" : (`service.${action}` as const),
        payload = { service: id },
        key = parseDirectOpsIdempotency(req.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
        retained = await lookupMaintenanceJob(type, payload, adminSession.user.id, key);
      if (retained) return { ok: true, jobId: retained };
      // Verify the id is a known service before enqueueing — prevents the job
      // runner from spawning a `docker compose start <unknown>` call (or worse,
      // a flag-shaped id bleeding into the docker-compose argv).
      let registry: ReturnType<typeof getServiceRegistry>;
      try {
        registry = getServiceRegistry();
      } catch {
        reply.status(503);
        return { error: "Service registry not available" };
      }
      if (!registry.get(id)) {
        reply.status(404);
        return { error: `Service "${id}" not found` };
      }
      if (coreRestart) {
        try {
          const inventory = await executeAndWait(
            createApiOpsClient(),
            { kind: "services.inspect" },
            createDurableOpsKey("admin.core-restart.inspect", `${adminSession.user.id}:${id}`),
            { signal: AbortSignal.timeout(15_000) },
          );
          const decision = inventory.services.find((s) => s.serviceId === id)?.actions.restart;
          if (!decision?.available || decision.workflow !== "core-restart") {
            reply.status(503);
            return { error: "Core service restart is not available" };
          }
        } catch {
          reply.status(503);
          return { error: "Core service restart is not available" };
        }
      }
      await refuseWhileUpdateOpen(type, payload, adminSession.user.id);
      const jobId = await jobRunner.enqueueMaintenance(type, payload, adminSession.user.id, key);
      await writeAuditLog({
        actorId: adminSession.user.id,
        targetId: id,
        action: SERVICE_ACTION_AUDIT[action],
        request: req,
      });
      return { ok: true, jobId };
    },
    { beforeValidation: serviceActionLimit.preHandler() },
  );

  // GET /admin/services/selection — requested + effective selection roots
  registerServiceAdminRoute(app, "getAdminServiceSelection", async (_req, reply) => {
    let registry: ReturnType<typeof getServiceRegistry>;
    try {
      registry = getServiceRegistry();
    } catch {
      reply.status(503);
      return { error: "Service registry not available" };
    }
    return await getServiceSelectionSummary(registry);
  });

  // PUT /admin/services/selection — persist selected root services
  registerServiceAdminRoute(
    app,
    "setAdminServiceSelection",
    async (req, reply) => {
      let registry: ReturnType<typeof getServiceRegistry>;
      try {
        registry = getServiceRegistry();
      } catch {
        reply.status(503);
        return { error: "Service registry not available" };
      }

      const selectedRoots = [...new Set(req.body.selectedRoots)];
      let validated: Awaited<ReturnType<typeof validateServiceSelectionForWrite>>;
      try {
        validated = await validateServiceSelectionForWrite(registry, selectedRoots);
      } catch (err) {
        reply.status(400);
        return { error: (err as Error).message };
      }

      const operationKey = createDirectAdminOpsKey(
        getAdminSession(req).user.id,
        parseDirectOpsIdempotency(req.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
      );
      const applied = await applyTrustedConfiguration({
        kind: "serviceSelection.apply",
        selectedRoots: validated.normalized,
        actorId: getAdminSession(req).user.id,
        operationKey,
      });
      const summary = await getServiceSelectionSummary(registry, validated.normalized);
      const adminSession = getAdminSession(req);
      await writeAuditLog({
        actorId: adminSession.user.id,
        targetId: "selection",
        action: "service.selection.update",
        details: {
          selectedRoots: summary.selectedRoots,
          effectiveIds: summary.effectiveIds,
        },
        request: req,
      });

      return { ok: true, revisionId: applied.revisionId, summary };
    },
    {
      beforeValidation: async (_request, reply) => {
        try {
          getServiceRegistry();
        } catch {
          return reply.code(503).send({ error: "Service registry not available" });
        }
      },
    },
  );

  // POST /admin/services/bulk-action — enqueue CLI-backed bulk service actions
  registerServiceAdminRoute(app, "runAdminServicesBulkAction", async (req, reply) => {
    const adminSession = getAdminSession(req),
      key = parseDirectOpsIdempotency(req.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
      retained = await lookupMaintenanceJob(
        "service.batch.run",
        req.body,
        adminSession.user.id,
        key,
      );
    if (retained) return { ok: true, jobId: retained };
    const action = req.body?.action;
    if (!action || !BULK_SERVICE_ACTIONS.has(action)) {
      reply.status(400);
      return { error: "Invalid action (expected start|stop|restart|update|build)" };
    }
    const allowedKeys =
      action === "build"
        ? new Set(["action", "serviceIds", "all", "region", "continueOnError", "presetIds"])
        : action === "update"
          ? new Set(["action", "serviceIds", "noDeps", "presetIds"])
          : new Set(["action", "serviceIds", "presetIds"]);
    if (!hasOnlyBodyKeys(req.body, allowedKeys)) {
      reply.status(400);
      return { error: "Request contains unsupported fields" };
    }

    let serviceIds: string[];
    try {
      serviceIds = [
        ...new Set([
          ...(req.body.serviceIds ?? []),
          ...coreServices.expandPresets(req.body.presetIds ?? []),
        ]),
      ];
      const registry = getServiceRegistry();
      if (serviceIds.some((id) => !registry.get(id)))
        return reply
          .code(400)
          .send({ error: "Selected preset or service contains an uninstalled service" });
    } catch (error) {
      if (error instanceof coreServices.UnknownPresetError)
        return reply.code(400).send({ error: "Unknown service preset" });
      return reply.code(503).send({ error: "Service registry not available" });
    }
    if (action !== "build" && serviceIds.length === 0) {
      reply.status(400);
      return { error: `Action "${action}" requires one or more serviceIds` };
    }
    if (
      action === "build" &&
      ("all" in req.body ? req.body.all : undefined) !== true &&
      serviceIds.length === 0
    ) {
      reply.status(400);
      return { error: 'Build action requires serviceIds or explicit "all": true' };
    }

    const region = "region" in req.body ? req.body.region?.trim() || undefined : undefined;
    await refuseWhileUpdateOpen("service.batch.run", {}, adminSession.user.id);
    const jobId = await jobRunner.enqueueMaintenance(
      "service.batch.run",
      {
        action,
        serviceIds,
        all: ("all" in req.body ? req.body.all : undefined) === true,
        region,
        ...("continueOnError" in req.body ? { continueOnError: req.body.continueOnError } : {}),
        ...("noDeps" in req.body ? { noDeps: req.body.noDeps } : {}),
      },
      adminSession.user.id,
      key,
      req.body,
    );

    await writeAuditLog({
      actorId: adminSession.user.id,
      targetId: serviceIds.join(",") || "all",
      action: SERVICE_ACTION_AUDIT[action],
      details: { serviceIds, all: ("all" in req.body ? req.body.all : undefined) === true, region },
      request: req,
    });

    return { ok: true, jobId };
  });

  // GET /admin/services/:id/config — schema + per-field resolved values with
  // sources. Mirrors the shape returned by the integration config endpoint so
  // the admin UI can render source badges (default / database / env) and
  // disable editing for fields currently overridden by `SERVICE_<ID>_<KEY>`
  // env vars on the host.
  registerServiceAdminRoute(app, "getAdminServiceConfig", async (req, reply) => {
    const svc = getServiceRegistry().get(req.params.id);
    if (!svc) {
      reply.status(404);
      return { error: "Service not found" };
    }
    // Reduce declared-secret fields to the "***" configured sentinel so a
    // credential never reaches the Config tab, mirroring the integration
    // detail route.
    const snapshot = await inspectServiceConfiguration(svc.manifest.id);
    const resolvedConfig = maskSecretConfigValues(snapshot.resolved, svc.manifest.configSchema);
    return {
      schema: svc.manifest.configSchema ?? null,
      resolvedConfig,
      envPrefix: serviceConfigEnvPrefix(svc.manifest.id),
      ownership: snapshot.ownership,
    };
  });

  // POST /admin/services/:id/config — merge per-service config updates (JSONB upsert)
  registerServiceAdminRoute(
    app,
    "updateAdminServiceConfig",
    async (req, reply) => {
      const svc = getServiceRegistry().get(req.params.id);
      if (!svc) {
        reply.status(404);
        return { error: "Service not found" };
      }
      const body = { ...req.body.config };
      const managedKeys = await managedSettingsFor(`service:${svc.manifest.id}`, Object.keys(body));
      for (const key of Object.keys(body)) {
        const managed = managedKeys.get(key);
        if (managed)
          return reply.code(409).send({ code: EXTENSION_SETTING_MANAGED_CODE, ...managed });
      }
      const unset: string[] = [];
      const properties = svc.manifest.configSchema?.properties as
        | Record<string, { readOnly?: boolean; type?: string }>
        | undefined;
      for (const key of Object.keys(body)) {
        if (
          body[key] === null &&
          svc.isBuiltIn &&
          (SERVICE_RESOURCE_FIELDS as readonly string[]).includes(key) &&
          properties?.[key] &&
          properties[key].readOnly !== true &&
          !(
            Array.isArray(svc.manifest.configSchema?.required) &&
            svc.manifest.configSchema.required.includes(key)
          )
        ) {
          unset.push(key);
          delete body[key];
        }
      }
      // Validate against the manifest's configSchema so operators can't store
      // values the service won't accept at startup. Same validator used by the
      // integration config endpoint.
      const { updates: config, errors } = validateConfigBody(body, svc.manifest.configSchema, {
        // Service manifests don't model "enabled" today; nothing to reject.
        rejectEnabled: false,
        // Service configs don't yet declare secret fields, but reject them
        // anyway so future secret declarations don't accidentally land here.
        rejectSecrets: true,
      });
      if (errors.length > 0) {
        reply.status(400);
        return { error: "Invalid configuration", errors };
      }
      const adminSession = getAdminSession(req);
      await applyTrustedConfiguration({
        kind: "serviceConfig.apply",
        serviceId: req.params.id,
        actorId: adminSession.user.id,
        operationKey: createDirectAdminOpsKey(
          adminSession.user.id,
          parseDirectOpsIdempotency(req.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
        ),
        overlay: {
          purpose: "service-config",
          coordinatorMode: "ensure-running",
          changes: [
            {
              kind: "service-config",
              serviceId: req.params.id,
              set: trustedConfigurationPayloadSchema.shape.serviceConfigs.element.shape.values.parse(
                config,
              ),
              unset,
            },
          ],
        },
      });
      await writeAuditLog({
        actorId: adminSession.user.id,
        targetId: req.params.id,
        action: "service.config.update",
        details: { keys: [...Object.keys(config), ...unset] },
        request: req,
      });
      return { ok: true };
    },
    {
      beforeValidation: async (req, reply) => {
        const { id } = req.params as { id: string };
        const svc = getServiceRegistry().get(id);
        if (!svc) return reply.code(404).send({ error: "Service not found" });
      },
    },
  );

  // Service credentials (the container vault). Mirrors the integration
  // credentials API, but applying a change re-renders the secret files and
  // replaces the service container (services bake env/secrets at create time — no live
  // reload). Requires Docker host-control; otherwise the caller gets
  // `needsRender` and must render + apply on the host.
  // GET /admin/services/:id/credentials — declared secret fields + per-field
  // status (vault | missing), setup guides, and who set each + when.
  registerServiceAdminRoute(app, "getAdminServiceCredentials", async (req, reply) => {
    const svc = getServiceRegistry().get(req.params.id);
    if (!svc) {
      reply.status(404);
      return { error: "Service not found" };
    }
    const fields = getSecretFields(svc.manifest.configSchema);
    const snapshot = await inspectServiceConfiguration(svc.manifest.id);
    const vault = await listServiceSecrets(svc.manifest.id);
    const vaultByKey = new Map(vault.map((v) => [v.key, v]));
    return {
      serviceId: svc.manifest.id,
      secretsConfigured: isSecretsConfigured(),
      credentials: fields.map((f) => {
        const v = vaultByKey.get(f.key);
        const resolved = snapshot.resolved[f.key];
        return {
          key: f.key,
          title: f.title,
          description: f.description,
          setup: f.setup,
          source:
            resolved === undefined ||
            resolved.value === undefined ||
            resolved.value === null ||
            resolved.value === ""
              ? ("missing" as const)
              : resolved.source,
          ownership: snapshot.ownership[f.key],
          managedBy: managedServiceCredential(svc.manifest.id, f.key),
          updatedAt: v?.updatedAt?.toISOString(),
          updatedBy: v?.updatedBy ?? null,
        };
      }),
    };
  });

  // PUT /admin/services/:id/credentials/:key — set or rotate a secret.
  registerServiceAdminRoute(
    app,
    "setAdminServiceCredential",
    async (req, reply) => {
      const svc = getServiceRegistry().get(req.params.id);
      if (!svc) {
        reply.status(404);
        return { error: "Service not found" };
      }
      if (!isValidSecretKey(req.params.key)) {
        reply.status(400);
        return { error: "Invalid credential key" };
      }
      if (isManagedTransitCredential(svc.manifest.id, req.params.key))
        return reply.code(409).send({
          code: TRANSIT_CREDENTIAL_MANAGED_CODE,
          error: "Use the pinned transit feed credential workflow.",
        });
      if (isProvisioningOwnedDawarichCredential(svc.manifest.id, req.params.key)) {
        reply.status(409);
        return {
          code: DAWARICH_CREDENTIAL_MANAGED_CODE,
          error: DAWARICH_CREDENTIAL_MANAGED_ERROR,
        };
      }
      if (isPlatformProvisionedCredential(svc, req.params.key)) {
        reply.status(409);
        return {
          code: PLATFORM_CREDENTIAL_MANAGED_CODE,
          error: PLATFORM_CREDENTIAL_MANAGED_ERROR,
        };
      }
      const managedBySetting = await extensionManagedServiceKey(
        svc.manifest.id,
        req.params.key,
        true,
      );
      if (managedBySetting) return reply.code(409).send(managedBySetting);
      const keyProblem = secretsKeyProblem();
      if (keyProblem) {
        reply.status(400);
        return { error: `Secret vault not configured: ${keyProblem}` };
      }
      const field = getSecretFields(svc.manifest.configSchema).find(
        (f) => f.key === req.params.key,
      );
      if (!field) {
        reply.status(400);
        return { error: `"${req.params.key}" is not a declared secret field of this service` };
      }
      const value = req.body?.value;
      if (typeof value !== "string" || value.trim() === "") {
        reply.status(400);
        return { error: "value must be a non-empty string" };
      }
      const adminSession = getAdminSession(req);
      const applied = await applyTrustedConfiguration({
        kind: "vault.apply",
        serviceId: svc.manifest.id,
        actorId: adminSession.user.id,
        followUp: "service-apply",
        operationKey: createDirectAdminOpsKey(
          adminSession.user.id,
          parseDirectOpsIdempotency(req.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
        ),
        overlay: {
          purpose: "service-secret",
          coordinatorMode: "ensure-running",
          changes: [
            {
              kind: "service-secret",
              serviceId: svc.manifest.id,
              key: req.params.key,
              action: "set",
              value,
            },
          ],
        },
      });
      await writeAuditLog({
        actorId: adminSession.user.id,
        targetId: svc.manifest.id,
        action: "service.credential.set",
        details: { key: req.params.key },
        request: req,
      });
      return { ok: true as const, jobId: applied.jobId };
    },
    {
      beforeValidation: async (req, reply) => {
        const { id, key } = req.params as { id: string; key: string };
        const svc = getServiceRegistry().get(id);
        if (!svc) return reply.code(404).send({ error: "Service not found" });
        if (!isValidSecretKey(key))
          return reply.code(400).send({ error: "Invalid credential key" });
        if (isManagedTransitCredential(svc.manifest.id, key))
          return reply.code(409).send({
            code: TRANSIT_CREDENTIAL_MANAGED_CODE,
            error: "Use the pinned transit feed credential workflow.",
          });
        if (isProvisioningOwnedDawarichCredential(svc.manifest.id, key))
          return reply.code(409).send({
            code: DAWARICH_CREDENTIAL_MANAGED_CODE,
            error: DAWARICH_CREDENTIAL_MANAGED_ERROR,
          });
        if (isPlatformProvisionedCredential(svc, key))
          return reply.code(409).send({
            code: PLATFORM_CREDENTIAL_MANAGED_CODE,
            error: PLATFORM_CREDENTIAL_MANAGED_ERROR,
          });
        const managedBySetting = await extensionManagedServiceKey(svc.manifest.id, key, true);
        if (managedBySetting) return reply.code(409).send(managedBySetting);
      },
    },
  );

  // DELETE /admin/services/:id/credentials/:key — remove a secret.
  registerServiceAdminRoute(
    app,
    "deleteAdminServiceCredential",
    async (req, reply) => {
      const svc = getServiceRegistry().get(req.params.id);
      if (!svc) {
        reply.status(404);
        return { error: "Service not found" };
      }
      if (!isValidSecretKey(req.params.key)) {
        reply.status(400);
        return { error: "Invalid credential key" };
      }
      if (isManagedTransitCredential(svc.manifest.id, req.params.key))
        return reply.code(409).send({
          code: TRANSIT_CREDENTIAL_MANAGED_CODE,
          error: "Use the pinned transit feed credential workflow.",
        });
      if (isProvisioningOwnedDawarichCredential(svc.manifest.id, req.params.key)) {
        reply.status(409);
        return {
          code: DAWARICH_CREDENTIAL_MANAGED_CODE,
          error: DAWARICH_CREDENTIAL_MANAGED_ERROR,
        };
      }
      if (isPlatformProvisionedCredential(svc, req.params.key)) {
        reply.status(409);
        return {
          code: PLATFORM_CREDENTIAL_MANAGED_CODE,
          error: PLATFORM_CREDENTIAL_MANAGED_ERROR,
        };
      }
      const managedBySetting = await extensionManagedServiceKey(
        svc.manifest.id,
        req.params.key,
        true,
      );
      if (managedBySetting) return reply.code(409).send(managedBySetting);
      // Mirror the PUT handler's declared-field check. A stored key can
      // legitimately outlive its declaration (the service's manifest changed
      // after the operator set it) and such rows still render into the secret
      // files, so removal must stay possible for anything actually held in the
      // vault — but not for a key that is neither declared nor stored.
      const declared = getSecretFields(svc.manifest.configSchema).some(
        (f) => f.key === req.params.key,
      );
      if (!declared) {
        const stored = await listServiceSecrets(svc.manifest.id);
        if (!stored.some((s) => s.key === req.params.key)) {
          reply.status(400);
          return { error: `"${req.params.key}" is not a declared secret field of this service` };
        }
      }
      const adminSession = getAdminSession(req);
      const applied = await applyTrustedConfiguration({
        kind: "vault.apply",
        serviceId: svc.manifest.id,
        actorId: adminSession.user.id,
        followUp: "service-apply",
        operationKey: createDirectAdminOpsKey(
          adminSession.user.id,
          parseDirectOpsIdempotency(req.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
        ),
        overlay: {
          purpose: "service-secret",
          coordinatorMode: "ensure-running",
          changes: [
            {
              kind: "service-secret",
              serviceId: svc.manifest.id,
              key: req.params.key,
              action: "delete",
            },
          ],
        },
      });
      await writeAuditLog({
        actorId: adminSession.user.id,
        targetId: svc.manifest.id,
        action: "service.credential.delete",
        details: { key: req.params.key },
        request: req,
      });
      return { ok: true as const, jobId: applied.jobId };
    },
    {
      beforeValidation: async (req, reply) => {
        const { id, key } = req.params as { id: string; key: string };
        const svc = getServiceRegistry().get(id);
        if (!svc) return reply.code(404).send({ error: "Service not found" });
        if (!isValidSecretKey(key))
          return reply.code(400).send({ error: "Invalid credential key" });
        if (isManagedTransitCredential(svc.manifest.id, key))
          return reply.code(409).send({
            code: TRANSIT_CREDENTIAL_MANAGED_CODE,
            error: "Use the pinned transit feed credential workflow.",
          });
        if (isProvisioningOwnedDawarichCredential(svc.manifest.id, key))
          return reply.code(409).send({
            code: DAWARICH_CREDENTIAL_MANAGED_CODE,
            error: DAWARICH_CREDENTIAL_MANAGED_ERROR,
          });
        if (isPlatformProvisionedCredential(svc, key))
          return reply.code(409).send({
            code: PLATFORM_CREDENTIAL_MANAGED_CODE,
            error: PLATFORM_CREDENTIAL_MANAGED_ERROR,
          });
        const managedBySetting = await extensionManagedServiceKey(svc.manifest.id, key, true);
        if (managedBySetting) return reply.code(409).send(managedBySetting);
      },
    },
  );

  // GET /admin/services/:id/logs — stream logs as plain text
  registerServiceAdminRoute(
    app,
    "streamAdminServiceLogs",
    async (req, reply) => {
      const adminSession = getAdminSession(req);
      let idempotencyValue: string;
      try {
        idempotencyValue = parseDirectOpsIdempotency(req.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]);
      } catch (error) {
        reply.status(400);
        return { error: (error as Error).message };
      }
      const follow = req.query.follow !== false && req.query.follow !== "false";
      const download = isServiceLogDownload(req.query);
      if (download && follow) return reply.code(400).send({ error: "Download needs follow=false" });
      const operationKey = createDirectAdminOpsKey(adminSession.user.id, idempotencyValue);
      await writeAuditLog({
        actorId: adminSession.user.id,
        targetId: req.params.id,
        action: "service.log.read",
        request: req,
      });
      const tail = Number(req.query.lines ?? 200);
      const maxDurationSeconds = Number(req.query.maxDurationSeconds ?? 900);
      if (download) {
        let snapshot: Awaited<ReturnType<typeof dockerComposeLogSnapshot>>;
        try {
          snapshot = await dockerComposeLogSnapshot(req.params.id, tail);
        } catch {
          return reply.code(503).send({ error: "Service log snapshot is not available" });
        }
        reply.raw.setHeader("Content-Type", "text/plain; charset=utf-8");
        reply.raw.setHeader(
          "Content-Disposition",
          `attachment; filename="${req.params.id}-${serviceLogTimestamp(new Date())}.log"`,
        );
        reply.raw.setHeader("Cache-Control", "no-store");
        reply.raw.setHeader("X-Content-Type-Options", "nosniff");
        reply.hijack();
        for (const line of snapshot.lines) reply.raw.write(`${line}\n`);
        if (snapshot.truncated) reply.raw.write("Log snapshot truncated.\n");
        reply.raw.end();
        return reply;
      }
      // Hijack bypasses Fastify header flushing; set the actual raw response.
      reply.raw.setHeader("Content-Type", "text/plain; charset=utf-8");
      reply.hijack();
      // Community and built-in services stream through the same typed
      // agent operation; the API no longer spawns a Docker log process.
      await dockerComposeLogs(req.params.id, reply.raw, {
        tail,
        follow,
        maxDurationSeconds,
        operationKey,
      });
      return reply;
    },
    {
      beforeValidation: async (req, reply) => {
        let registry: ReturnType<typeof getServiceRegistry>;
        try {
          registry = getServiceRegistry();
        } catch {
          reply.status(503);
          return reply.send({ error: "Service registry not available" });
        }
        const service = registry.get((req.params as { id: string }).id);
        if (!service) {
          reply.status(404);
          return reply.send({ error: `Service "${(req.params as { id: string }).id}" not found` });
        }
        try {
          parseDirectOpsIdempotency(req.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]);
        } catch (error) {
          return reply.code(400).send({ error: (error as Error).message });
        }
      },
      // Only downloads count against the download limit; the panel's
      // reconnects and snapshot reloads stay unlimited as before.
      preHandler: async (req, reply) => {
        if (!isServiceLogDownload(req.query as { download?: boolean | "true" | "false" })) return;
        return serviceLogDownloadLimit.preHandler()(req, reply);
      },
    },
  );

  // GET /admin/deployment — deployment mode detection
  registerServiceAdminRoute(app, "getAdminDeployment", async () => {
    const { INFRA_DIR, isDockerAvailable } = await import("../services/admin-ops");
    const dockerAvailable = await isDockerAvailable();
    const hostDir = process.env.OPENMAPX_HOST_DIR?.trim();
    return {
      selfHosted: isSelfHostedDeployment(),
      dockerAvailable,
      hostControlConfigured: hostControlConfigured(),
      hostDir: hostDir ?? null,
      // True once a configuration generation is applied: its render bakes the
      // applied services into the API container; a host-run API sees the generation.
      composeRendered:
        coreServices.parseServiceIdList(process.env[coreServices.APPLIED_SERVICES_ENV]) !== null ||
        existsSync(
          coreServices.currentConfigurationFile(INFRA_DIR, coreServices.GENERATED_COMPOSE_FILE),
        ),
      infraDir: INFRA_DIR,
    };
  });

  // POST /admin/services/check — docker compose ps summary
  registerServiceAdminRoute(app, "checkAdminServices", async (request) => {
    const adminSession = getAdminSession(request);
    const { inventory, at } = await readServiceInventoryReading();
    await writeAuditLog({
      actorId: adminSession.user.id,
      action: "service.health.check",
      request,
    });
    return {
      acquisition: inventory.acquisition,
      statuses: inventory.services.map((s) => ({ service: s.id, state: s.status })),
      // When the shared inspection was taken, which may be up to 10 seconds ago.
      checkedAt: new Date(at).toISOString(),
    };
  });

  // GET /admin/services/data — data inventory (OSM, builds, MOTIS health)
  registerServiceAdminRoute(app, "getAdminServiceData", async (request) => {
    const [inventory, datasets] = await Promise.all([
      executeAndWait(
        createApiOpsClient(),
        { kind: "data.inspect", ...request.query },
        createDurableOpsKey("admin.data.inspect", JSON.stringify(request.query)),
        { signal: AbortSignal.timeout(30_000) },
      ),
      readDataManagerDatasets(),
    ]);
    const osmExtract = osmExtractFor(inventory.osm, datasets);
    return {
      ...inventory,
      ...(osmExtract ? { osmExtract } : {}),
      fetchedAt: new Date().toISOString(),
    };
  });

  // GET /admin/services/backups — list on-disk backup manifests
  registerServiceAdminRoute(app, "listAdminServiceBackups", async () => {
    const [inventory, target] = await Promise.all([readBackupInventory(), readTargetView()]);
    return presentBackupInventory(inventory, target);
  });

  // GET /admin/services/backups/status — schedule, last run, free space, last prune, off-host target
  registerServiceAdminRoute(app, "getAdminBackupStatus", async (_req, reply) => {
    try {
      const [status, offHost] = await Promise.all([readAdminBackupStatus(), readOffHostStatus()]);
      return { ...status, ...offHost };
    } catch {
      reply.status(503);
      return { error: "The backup status is not available" };
    }
  });

  // POST /admin/services/backups — create backup job
  registerServiceAdminRoute(app, "createAdminServiceBackup", async (req, reply) => {
    if (!hasOnlyBodyKeys(req.body, new Set(["name", "scope", "copyOffHost"]))) {
      reply.status(400);
      return { error: "Request contains unsupported fields" };
    }
    const copyOffHost = req.body?.copyOffHost;
    if (copyOffHost !== undefined && typeof copyOffHost !== "boolean") {
      reply.status(400);
      return { error: "copyOffHost is true or false" };
    }
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (name) {
      try {
        assertValidBackupName(name);
      } catch (err) {
        reply.status(400);
        return { error: (err as Error).message };
      }
    }
    const scopeIds =
      req.body?.scope === undefined ? undefined : backupScopeServiceIds(req.body.scope);
    if (scopeIds === null) {
      reply.status(400);
      return { error: "A scoped backup names at least one service" };
    }

    const adminSession = getAdminSession(req),
      payload = {
        operation: "create",
        name: name || undefined,
        ...(scopeIds ? { scope: { serviceIds: scopeIds } } : {}),
        ...(copyOffHost === true ? { copyOffHost: true } : {}),
      },
      key = parseDirectOpsIdempotency(req.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
      // A retry of a recorded request returns its job, even while an update is open.
      retained = await lookupMaintenanceJob(
        "backup.operation.run",
        payload,
        adminSession.user.id,
        key,
      );
    if (retained) return { ok: true, jobId: retained };
    if (copyOffHost === true) {
      const target = activeBackupTarget();
      const refused = target ? targetNotSetUp(target.provider)?.message : NO_BACKUP_TARGET_MESSAGE;
      if (refused) {
        reply.status(409);
        return { error: refused };
      }
    }
    const busy = await backupStoreConflict(reply);
    if (busy) return busy;
    await refuseWhileUpdateOpen("backup.operation.run", payload, adminSession.user.id);
    const jobId = await jobRunner.enqueueMaintenance(
      "backup.operation.run",
      payload,
      adminSession.user.id,
      key,
    );
    await writeAuditLog({
      actorId: adminSession.user.id,
      targetId: name || "auto",
      action: "backup.create",
      details: {
        name: name || null,
        ...(scopeIds ? { serviceIds: scopeIds } : {}),
        ...(copyOffHost === true ? { copyOffHost: true } : {}),
        jobId,
      },
      request: req,
    });
    return { ok: true, jobId };
  });

  // POST /admin/services/backups/:name/restore — restore backup job
  registerServiceAdminRoute(app, "restoreAdminServiceBackup", async (req, reply) => {
    if (!hasOnlyBodyKeys(req.body, new Set(["serviceIds", "stopRunning"]))) {
      reply.status(400);
      return { error: "Request contains unsupported fields" };
    }
    const name = req.params.name.trim();
    try {
      assertValidBackupName(name);
    } catch (err) {
      reply.status(400);
      return { error: (err as Error).message };
    }

    const serviceIds = [...new Set(req.body?.serviceIds ?? [])],
      adminSession = getAdminSession(req),
      payload = {
        operation: "restore",
        name,
        serviceIds,
        stopRunning: req.body?.stopRunning === true,
      },
      key = parseDirectOpsIdempotency(req.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
      retained = await lookupMaintenanceJob(
        "backup.operation.run",
        payload,
        adminSession.user.id,
        key,
      );
    if (retained) return { ok: true, jobId: retained };
    const busy = await backupStoreConflict(reply);
    if (busy) return busy;

    const inventory = await readBackupInventory({ maxAgeMs: 0 });
    const target = inventory.backups.find((backup) => backup.backupId === name);
    if (!target) {
      reply.status(404);
      return { error: `Backup not found: ${name}` };
    }
    if (target.corrupt) {
      reply.status(409);
      return {
        error: `Backup '${name}' is corrupt and cannot be restored: ${target.corruptReason ?? "unknown reason"}`,
      };
    }

    let jobId: string;
    try {
      await refuseWhileUpdateOpen("backup.operation.run", payload, adminSession.user.id);
      jobId = await jobRunner.enqueueMaintenance(
        "backup.operation.run",
        payload,
        adminSession.user.id,
        key,
      );
    } finally {
      invalidateBackupInventory();
    }
    await writeAuditLog({
      actorId: adminSession.user.id,
      targetId: name,
      action: "backup.restore",
      details: { serviceIds, stopRunning: req.body?.stopRunning === true, jobId },
      request: req,
    });
    return { ok: true, jobId };
  });

  // DELETE /admin/services/backups/:name — delete backup job
  registerServiceAdminRoute(app, "deleteAdminServiceBackup", async (req, reply) => {
    if (!hasOnlyBodyKeys(req.body, new Set(["locations"]))) {
      reply.status(400);
      return { error: "Request contains unsupported fields" };
    }
    const locations = backupDeleteLocations(req.body?.locations);
    if (locations === null) {
      reply.status(400);
      return { error: "Name each location, local or target, at most once" };
    }
    const name = req.params.name.trim();
    try {
      assertValidBackupName(name);
    } catch (err) {
      reply.status(400);
      return { error: (err as Error).message };
    }

    const adminSession = getAdminSession(req),
      payload = { operation: "delete", name, ...(locations ? { locations } : {}) },
      key = parseDirectOpsIdempotency(req.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
      retained = await lookupMaintenanceJob(
        "backup.operation.run",
        payload,
        adminSession.user.id,
        key,
      );
    if (retained) return { ok: true, jobId: retained };
    if (locations?.includes("target")) {
      const target = activeBackupTarget();
      const refused = target ? targetNotSetUp(target.provider)?.message : NO_BACKUP_TARGET_MESSAGE;
      if (refused) {
        reply.status(409);
        return { error: refused };
      }
    }
    // A delete of the target's copy alone touches neither the local store nor
    // the agent: a copy may exist there without a local backup.
    if (locations === undefined || locations.includes("local")) {
      const busy = await backupStoreConflict(reply);
      if (busy) return busy;

      const inventory = await readBackupInventory({ maxAgeMs: 0 });
      const target = inventory.backups.find((backup) => backup.backupId === name);
      if (!target) {
        reply.status(404);
        return { error: `Backup not found: ${name}` };
      }
      if (target.corruptReason === "unsafe_entry") {
        reply.status(409);
        return {
          error: `'${name}' is not a backup directory (for example a link or a file); remove it on the host`,
        };
      }
    }

    let jobId: string;
    try {
      await refuseWhileUpdateOpen("backup.operation.run", payload, adminSession.user.id);
      jobId = await jobRunner.enqueueMaintenance(
        "backup.operation.run",
        payload,
        adminSession.user.id,
        key,
      );
    } finally {
      invalidateBackupInventory();
    }
    await writeAuditLog({
      actorId: adminSession.user.id,
      targetId: name,
      action: "backup.delete",
      details: { ...(locations ? { locations } : {}), jobId },
      request: req,
    });
    return { ok: true, jobId };
  });

  // POST /admin/services/backups/:name/copy — copy one backup to the off-host target now
  registerServiceAdminRoute(app, "copyAdminServiceBackup", async (req, reply) => {
    if (!hasOnlyBodyKeys(req.body, new Set())) {
      reply.status(400);
      return { error: "Request contains unsupported fields" };
    }
    const name = req.params.name.trim();
    try {
      assertValidBackupName(name);
    } catch (err) {
      reply.status(400);
      return { error: (err as Error).message };
    }

    const adminSession = getAdminSession(req),
      payload = { name },
      key = parseDirectOpsIdempotency(req.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
      retained = await lookupMaintenanceJob("backup.copy.run", payload, adminSession.user.id, key);
    if (retained) return { ok: true, jobId: retained };
    const target = activeBackupTarget();
    if (!target) {
      reply.status(409);
      return { error: NO_BACKUP_TARGET_MESSAGE };
    }
    const notSetUp = targetNotSetUp(target.provider);
    if (notSetUp) {
      reply.status(409);
      return { error: notSetUp.message };
    }
    const running = await longBackupJobConflict();
    if (running) {
      reply.status(409);
      return running;
    }
    const inventory = await readBackupInventory({ maxAgeMs: 0 });
    const backup = inventory.backups.find((entry) => entry.backupId === name);
    if (!backup) {
      reply.status(404);
      return { error: `Backup not found: ${name}` };
    }
    if (backup.corrupt) {
      reply.status(409);
      return {
        error: `Backup '${name}' is corrupt and cannot be copied: ${backup.corruptReason ?? "unknown reason"}`,
      };
    }

    if (backup.foreign || backup.incompatibleKeys) {
      reply.status(409);
      return {
        error: backup.foreign
          ? `Backup ${name} belongs to another instance`
          : `Backup ${name} requires another key set`,
      };
    }

    let jobId: string;
    try {
      jobId = await jobRunner.enqueueMaintenance(
        "backup.copy.run",
        payload,
        adminSession.user.id,
        key,
      );
    } catch (error) {
      // Queued by another request since the check above: one long job at a time.
      if (!(error instanceof ActiveMaintenanceConflict)) throw error;
      reply.status(409);
      return { error: LONG_BACKUP_JOB_RUNNING };
    }
    await writeAuditLog({
      actorId: adminSession.user.id,
      targetId: name,
      action: "backup.copy",
      details: { target: target.id, jobId },
      request: req,
    });
    return { ok: true, jobId };
  });

  // POST /admin/services/backups/:name/verify — check a backup's files, or test-restore it, now
  registerServiceAdminRoute(app, "verifyAdminServiceBackup", async (req, reply) => {
    if (!hasOnlyBodyKeys(req.body, new Set(["level"]))) {
      reply.status(400);
      return { error: "Request contains unsupported fields" };
    }
    const level = (req.body as { level?: unknown } | undefined)?.level;
    if (level !== "integrity" && level !== "restore") {
      reply.status(400);
      return { error: "level is integrity or restore" };
    }
    const name = req.params.name.trim();
    try {
      assertValidBackupName(name);
    } catch (err) {
      reply.status(400);
      return { error: (err as Error).message };
    }

    const adminSession = getAdminSession(req),
      payload = { name, level },
      key = parseDirectOpsIdempotency(req.headers[DIRECT_OPS_IDEMPOTENCY_HEADER]),
      retained = await lookupMaintenanceJob(
        "backup.verify.run",
        payload,
        adminSession.user.id,
        key,
      );
    if (retained) return { ok: true, jobId: retained };
    const running = await longBackupJobConflict();
    if (running) {
      reply.status(409);
      return running;
    }
    const inventory = await readBackupInventory({ maxAgeMs: 0 });
    const backup = inventory.backups.find((entry) => entry.backupId === name);
    if (!backup) {
      reply.status(404);
      return { error: `Backup not found: ${name}` };
    }
    if (backup.corrupt) {
      reply.status(409);
      return {
        error: `Backup '${name}' is corrupt and cannot be verified: ${backup.corruptReason ?? "unknown reason"}`,
      };
    }
    if (level === "restore") {
      if (backup.scope !== "instance") {
        reply.status(409);
        return { error: RESTORE_TEST_NEEDS_INSTANCE_BACKUP };
      }
      // A host command's test, which the job table does not show; its lock may be stale.
      if (inventory.verifying) {
        reply.status(409);
        return { error: HOST_RESTORE_TEST_LOCK_HELD };
      }
      if ((await activeBackupInterruption()) === "update") {
        reply.status(409);
        return { error: RESTORE_TEST_WAITS_FOR_UPDATE };
      }
    }

    let jobId: string;
    try {
      jobId = await jobRunner.enqueueMaintenance(
        "backup.verify.run",
        level === "restore"
          ? {
              ...payload,
              manifestWithoutExpirySha256: backup.manifestWithoutExpirySha256,
              ...(backup.foreign || backup.incompatibleKeys ? { excludeFromHealth: true } : {}),
            }
          : payload,
        adminSession.user.id,
        key,
        payload,
      );
    } catch (error) {
      // Queued by another request since the check above: one long job at a time.
      if (!(error instanceof ActiveMaintenanceConflict)) throw error;
      reply.status(409);
      return { error: LONG_BACKUP_JOB_RUNNING };
    }
    await writeAuditLog({
      actorId: adminSession.user.id,
      targetId: name,
      action: "backup.verify",
      details: { level, jobId },
      request: req,
    });
    return { ok: true, jobId };
  });
}
