import { existsSync } from "node:fs";
import { services as coreServices } from "@openmapx/core/server";
import { getSharedMobilityOperationsState } from "@openmapx/mobility-core/shared-mobility-orchestrator";
import type { FastifyInstance } from "fastify";
import {
  ActiveMaintenanceConflict,
  LONG_BACKUP_JOB_RUNNING,
} from "../services/active-maintenance-conflict";
import { assertValidBackupName, getServiceSelectionSummary } from "../services/admin-cli";
import { readCachedServicesStats } from "../services/agent-read-cache";
import { backupExportRefusal } from "../services/backup-export";
import type { BackupInventory } from "../services/backup-inventory";
import { readAdminBackupStatus, readBackupInventory } from "../services/backup-status";
import { deleteTargetCopy } from "../services/backup-targets/delete-copy";
import { invalidateTargetListing } from "../services/backup-targets/listing";
import {
  activeBackupTarget,
  NO_BACKUP_TARGET_MESSAGE,
  targetNotSetUp,
} from "../services/backup-targets/registry";
import { UNKNOWN_INSTANCE_ID_MESSAGE } from "../services/backup-targets/retention";
import {
  copiedNames,
  readOffHostStatus,
  readTargetView,
  type TargetView,
  targetCopies,
} from "../services/backup-targets/target-view";
import { inspectServiceConfiguration } from "../services/configuration-ownership-view";
import { hostControlConfigured, isSelfHostedDeployment } from "../services/deployment-mode";
import {
  createDirectAdminOpsKey,
  DIRECT_OPS_IDEMPOTENCY_HEADER,
  parseDirectOpsIdempotency,
} from "../services/direct-ops-idempotency";
import { jobRunner } from "../services/job-runner";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "../services/ops-client";
import { osmExtractFor, readDataManagerDatasets } from "../services/osm-extract";
import { lookupMaintenanceJob } from "../services/retained-maintenance-job";
import { readServiceInventory, readServiceInventoryReading } from "../services/service-inventory";
import { getServiceRegistry } from "../services/service-registry";
import { writeAuditLog } from "../utils/audit-log";
import { dockerComposeLogSnapshot, dockerComposeLogs } from "../utils/docker-compose";
import { maskSecretConfigValues } from "../utils/mask-config.js";
import { serviceLogDownloadLimit } from "../utils/rate-limit";
import { getAdminSession, requireAdmin } from "../utils/require-admin";
import { declareRouteAuth } from "../utils/route-auth.js";
import { getSecretFields } from "../utils/validate-config-body";
import { registerServiceAdminRoute } from "./admin-service-contract";

const { serviceConfigEnvPrefix } = coreServices;
function hasOnlyBodyKeys(body: unknown, allowed: ReadonlySet<string>): boolean {
  return (
    body === undefined ||
    (body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      Object.keys(body).every((key) => allowed.has(key)))
  );
}

function presentBackupInventory(inventory: BackupInventory, target: TargetView | null) {
  const warnings =
    inventory.warningCount + inventory.backups.filter((backup) => backup.corrupt === true).length;
  const copied = copiedNames(target, inventory.backups);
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

  // GET /admin/services/:id/config — schema + per-field resolved values with
  // sources, read-only: the admin UI shows each value's source and the
  // `SERVICE_<ID>_<KEY>` variable that changes it on the host.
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

  registerServiceAdminRoute(app, "getAdminServiceCredentials", async (req, reply) => {
    const svc = getServiceRegistry().get(req.params.id);
    if (!svc) {
      reply.status(404);
      return { error: "Service not found" };
    }
    const fields = getSecretFields(svc.manifest.configSchema);
    const snapshot = await inspectServiceConfiguration(svc.manifest.id);
    return {
      serviceId: svc.manifest.id,
      credentials: fields.map((f) => {
        return {
          key: f.key,
          title: f.title,
          description: f.description,
          setup: f.setup,
          ownership: snapshot.ownership[f.key],
          envVar: coreServices.serviceConfigEnvName(svc.manifest.id, f.key),
        };
      }),
    };
  });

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
    const inventory = await readBackupInventory();
    return presentBackupInventory(inventory, await readTargetView({ inventory }));
  });

  // GET /admin/services/backups/status — schedule, last run, free space, last prune, off-host target
  registerServiceAdminRoute(app, "getAdminBackupStatus", async (_req, reply) => {
    try {
      // Host keys can change without invalidating the API's inventory cache.
      const inventory = readBackupInventory({ maxAgeMs: 0 });
      const [status, offHost] = await Promise.all([
        readAdminBackupStatus(inventory),
        readOffHostStatus(inventory),
      ]);
      return { ...status, ...offHost };
    } catch {
      reply.status(503);
      return { error: "The backup status is not available" };
    }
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
    const running = await jobRunner.findActive("backup.copy.run");
    if (running) {
      reply.status(409);
      return { error: LONG_BACKUP_JOB_RUNNING, jobId: running.id };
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

    const refusal = backupExportRefusal(inventory.recipients, "nothing was copied");
    if (refusal) {
      reply.status(409);
      return { error: refusal };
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

  // DELETE /admin/services/backups/:name/copy — delete this instance's copy on the off-host target
  registerServiceAdminRoute(app, "deleteAdminServiceBackupCopy", async (req, reply) => {
    const name = req.params.name.trim();
    try {
      assertValidBackupName(name);
    } catch (err) {
      reply.status(400);
      return { error: (err as Error).message };
    }
    const target = activeBackupTarget();
    const refused = target ? targetNotSetUp(target.provider)?.message : NO_BACKUP_TARGET_MESSAGE;
    if (!target || refused) {
      reply.status(409);
      return { error: refused ?? NO_BACKUP_TARGET_MESSAGE };
    }
    // A failed delete may already have removed the sidecar, so it is recorded too.
    const audit = (details: Record<string, unknown>) =>
      writeAuditLog({
        actorId: getAdminSession(req).user.id,
        targetId: name,
        action: "backup.delete",
        details: { target: target.id, ...details },
        request: req,
      });
    try {
      const { instanceId } = await readBackupInventory();
      if (instanceId === null) throw new Error(UNKNOWN_INSTANCE_ID_MESSAGE);
      const deleted = await deleteTargetCopy(target, instanceId, name, AbortSignal.timeout(60_000));
      await audit({ deleted });
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await audit({ error: message });
      reply.status(502);
      return { error: message };
    } finally {
      invalidateTargetListing();
    }
  });
}
