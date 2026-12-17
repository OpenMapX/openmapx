import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { parseEnv } from "node:util";
import {
  backupMetadata,
  configurationHostFields,
  HOST_STATUS_FILE,
  HOST_UPDATE_CHECK_MS,
  type HostStatus,
  hostStatusSchema,
  leasedUntilByService,
  leaseStoreDirectory,
  openLeaseStore,
  parsePosixDfAvailableBytes,
} from "@openmapx/core/build-artifacts";
import { atomicWrite } from "@openmapx/core/release-files";
import { services } from "@openmapx/core/server";
import { instanceStorageRoots, measureStorage } from "@openmapx/core/storage";
import { execa } from "execa";
import { backupRetentionDays, ctxFromRepo } from "./backup-common";
import { apiDatabaseQuery } from "./backup-schedule";
import { withLocalDeadline } from "./execution-deadline";
import { inspectHostAttempt } from "./host-release-attempt";
import { log } from "./output";
import { repoPaths } from "./paths";
import { checkRelease } from "./release";
import {
  environmentChanged,
  releaseInspection,
  revertEnvironmentChanged,
} from "./release-inspection";
import type { HostContainers, RecoveryDeps } from "./service-recovery";

function deployment(infraDir: string) {
  const file = services.readOwnedStateFile(join(infraDir, ".env"), 1024 * 1024);
  if (!file) throw Error("Host configuration unavailable");
  return parseEnv(file.toString("utf8"));
}

async function observe<T>(read: () => Promise<T> | T): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

type ServiceReading = NonNullable<HostStatus["services"]>["services"][number];
function containerState(state: string): ServiceReading["state"] {
  switch (state) {
    case "running":
    case "created":
    case "restarting":
    case "paused":
      return state;
    case "dead":
    case "exited":
      return "stopped";
    default:
      return "unknown";
  }
}

/** Only observations, never container environment, raw labels, host paths or setting values. */
export async function publishHostStatus(
  rootDir: string,
  registry: services.ServiceRegistry,
  containers: HostContainers | null,
  docker: RecoveryDeps["docker"],
) {
  const { infraDir } = repoPaths(rootDir);
  const at = Date.now();
  const leases = openLeaseStore({
    directory: leaseStoreDirectory(infraDir),
    purpose: "host-cli",
  }).list();
  const deadlines = leasedUntilByService(leases);
  const maintenance = leases.find(
    (l) =>
      l.owner.executor === "host-cli" &&
      l.owner.principal === "host-cli" &&
      (l.state === "held" || l.state === "cancel_pending") &&
      l.owner.deadlineAt > at &&
      [
        "backup.restore",
        "backup.restore-instance",
        "release.apply",
        "release.finish",
        "release.revert",
      ].includes(l.ownerKind),
  );
  const drift =
    containers &&
    (await observe(() =>
      services.serviceDrift(
        infraDir,
        [...containers.values()].flatMap((item) =>
          item
            ? [
                {
                  serviceId: item.serviceId,
                  containerId: item.reading.containerId,
                  imageId: item.imageId,
                  configHash: item.configHash,
                  revisionId: item.revisionId,
                },
              ]
            : [],
        ),
      ),
    ));
  const shape = hostStatusSchema.shape;
  const inventory = await observe(() =>
    shape.services.parse(
      containers && {
        monitoringPausedSince: maintenance
          ? new Date(maintenance.createdAt).toISOString()
          : undefined,
        retiredContainerIds: [...registry.retiredServiceIds()].filter((id) => containers.has(id)),
        services: registry.list().map(({ manifest: { id } }) => {
          const item = containers.get(id);
          const health = item?.reading.health;
          return {
            serviceId: id,
            containerId: item?.reading.containerId,
            state: item
              ? containerState(item.reading.state)
              : item === null
                ? "unverified"
                : "stopped",
            health:
              health === "healthy" || health === "unhealthy" || health === "starting"
                ? health
                : undefined,
            startedAt: item?.startedAt,
            restartCount: item?.restartCount,
            leasedUntil: deadlines.get(id),
            drift: item === null ? undefined : drift?.[id],
          };
        }),
      },
    ),
  );
  const sources = await observe(() =>
    shape.sources.parse({
      revisionId: services.currentConfigurationGeneration(infraDir),
      sourceRevision: randomUUID(),
      services: configurationHostFields(registry.list(), deployment(infraDir)),
    }),
  );
  const driver = await observe(
    async () => (await docker(["info", "--format", "{{.Driver}}"])).trim() || null,
  );
  const storage = await observe(async () =>
    shape.storage.parse(await measureStorage(instanceStorageRoots(infraDir, driver))),
  );
  const postgres = await observe(async () =>
    shape.postgres.parse({
      availableBytes: parsePosixDfAvailableBytes(
        await docker([
          "exec",
          services.serviceContainerName(services.CORE_SERVICE_ID.postgis),
          "df",
          "-Pk",
          "/var/lib/postgresql",
        ]),
      ),
    }),
  );
  const system = await observe(async () =>
    shape.system.parse(
      await releaseInspection(
        rootDir,
        async (args, context) =>
          (
            await execa("docker", args, {
              cancelSignal: context.signal,
              timeout: 5000,
              ...(args[0] === "compose"
                ? { env: services.composeEnvironment(), extendEnv: false }
                : {}),
            })
          ).stdout,
      ).inspectSystem({ signal: AbortSignal.timeout(25_000), emitLog: () => {} }),
    ),
  );
  const open = await observe(() => services.openReleaseUpdate(infraDir));
  const held = open && (await observe(() => inspectHostAttempt(infraDir, open.update.updateId)));
  const engineHolds = await observe(() =>
    shape.release.shape.engineHolds.parse(services.readEngineHolds(infraDir)),
  );
  const release =
    (await observe(() =>
      shape.release.parse({
        ...(held
          ? {
              attempt: {
                updateId: held.attempt.updateId,
                attemptId: held.attempt.attemptId,
                state:
                  held.state === "running" || held.state === "stopped" ? held.state : "unverified",
              },
            }
          : {}),
        ...(engineHolds ? { engineHolds } : {}),
        ...environmentChanged(infraDir),
        ...(open ? revertEnvironmentChanged(infraDir, open.update.from.revisionId) : {}),
        releaseLeaseHeld: leases.some((l) => l.ownerKind.startsWith("release.")) ? true : undefined,
      }),
    )) ?? {};
  const backup = await observe(async () =>
    shape.backup.parse({
      ...(await backupMetadata(infraDir)),
      retentionDays: await observe(() => backupRetentionDays(infraDir)),
    }),
  );
  const status: HostStatus = {
    at,
    services: inventory,
    storage,
    postgres,
    system,
    release,
    sources,
    backup,
  };
  atomicWrite(join(infraDir, HOST_STATUS_FILE), `${JSON.stringify(status)}\n`, 0o600);
}

/** Claim the daily slot in the existing check row before contacting the registry.
 * A killed check is counted as a failed attempt, never retried every minute. */
export async function checkForUpdates(rootDir: string) {
  try {
    if (services.releaseSelection().kind === "local") return;
    const { infraDir } = repoPaths(rootDir);
    const env = deployment(infraDir).UPDATES_AUTOMATIC_CHECK?.trim();
    if (env && !["true", "1"].includes(env)) return;
    const ctx = ctxFromRepo(rootDir);
    const enabled = env
      ? "true"
      : "COALESCE((SELECT value='true'::jsonb FROM public.system_setting WHERE key='updates.automaticCheck'),true)";
    const claimed = await apiDatabaseQuery(
      ctx,
      `INSERT INTO public.platform_update_check AS checks (id,last_attempt_at,last_error,resolve_operation_key)
   SELECT 1,now(),NULL,NULL WHERE ${enabled}
   ON CONFLICT(id) DO UPDATE SET last_attempt_at=now(),last_error=excluded.last_error,resolve_operation_key=NULL
   WHERE checks.last_attempt_at IS NULL OR checks.last_attempt_at<=now()-interval '24 hours' OR checks.last_attempt_at>clock_timestamp() RETURNING id`,
    );
    if (claimed !== "1") return;
    try {
      await withLocalDeadline(HOST_UPDATE_CHECK_MS, () => checkRelease({ infraDir }));
    } catch (error) {
      await apiDatabaseQuery(
        ctx,
        "UPDATE public.platform_update_check SET last_error='The host release check did not finish.' WHERE id=1",
      );
      throw error;
    }
    await apiDatabaseQuery(
      ctx,
      "UPDATE public.platform_update_check SET last_success_at=now(),last_error=NULL WHERE id=1",
    );
  } catch {
    log.warn("Could not check the release channel. Run openmapx update check on the host.");
  }
}
