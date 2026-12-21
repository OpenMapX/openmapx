import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { atomicWrite } from "@openmapx/core/release-files";
import { services } from "@openmapx/core/server";
import { z } from "zod";
import { ctxFromRepo } from "./backup-common";
import { apiDatabaseQuery, hostLeases } from "./backup-schedule";
import { engineDocker } from "./docker";
import { HostTargetsBusyError, withHostTargets } from "./host-effect";
import { checkForUpdates, publishHostStatus } from "./host-status";
import { log } from "./output";
import { repoPaths } from "./paths";
import { loadRegistryWithSelection } from "./service-selection";

const STATE_FILE = "state/service-recovery.json";
const LOCK_FILE = "state/service-recovery.lock";
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const SERVICE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The receipts of the watchdog's attempts in `public.admin_job`, from which Admin shows them. */
export interface WatchdogReceipts {
  /** Fails every receipt an earlier run left running: it died during its attempt. */
  settleInterrupted(): Promise<void>;
  /** Records an attempt on `containerId` as running and returns the receipt's id. */
  begin(serviceId: string, containerId: string): Promise<string>;
  settle(id: string, ok: boolean): Promise<void>;
}

export interface RecoveryDeps {
  /** Runs `docker` and returns its output; throws on failure. */
  docker: (args: string[]) => Promise<string>;
  registry?: () => Promise<services.ServiceRegistry>;
  receipts: WatchdogReceipts;
  /** The services of this instance's selection. */
  services: () => Promise<ReadonlyArray<{ id: string; dependsOn: readonly string[] }>>;
  now?: () => Date;
}

const serviceState = z.strictObject({
  containerId: z.string().regex(CONTAINER_ID),
  startedAt: z.string().max(64).optional(),
  everHealthy: z.boolean(),
  unhealthy: z.number().int().nonnegative(),
  attempts: z.array(z.iso.datetime({ precision: 3 })),
});
const stateSchema = z.strictObject({
  version: z.literal(1),
  /** An attempt's receipt may still be running. */
  open: z.boolean(),
  services: z.record(z.string().regex(SERVICE_ID), serviceState),
});
type State = z.infer<typeof stateSchema>;

function readState(infraDir: string): State {
  const file = services.readOwnedStateFile(join(infraDir, STATE_FILE), 1024 * 1024);
  if (!file) return { version: 1, open: false, services: {} };
  let value: unknown;
  try {
    value = JSON.parse(file.toString("utf8"));
  } catch {
    value = undefined;
  }
  const parsed = stateSchema.safeParse(value);
  if (!parsed.success) throw Error(`Invalid ${STATE_FILE}. Remove it to start over.`);
  return parsed.data;
}

const writeState = (infraDir: string, state: State) =>
  atomicWrite(join(infraDir, STATE_FILE), `${JSON.stringify(state)}\n`, 0o600);

/** One snapshot of the deployment file. A timer must never inherit policy from the login shell. */
function watchdogOn(infraDir: string): boolean {
  const file = services.readOwnedStateFile(join(infraDir, ".env"), 1024 * 1024);
  if (!file) throw Error("Service recovery requires infra/docker/.env");
  const value = parseEnv(file.toString("utf8")).OPERATIONS_WATCHDOG?.trim() || "true";
  if (!["true", "false", "1", "0"].includes(value)) throw Error("Invalid OPERATIONS_WATCHDOG");
  return value === "true" || value === "1";
}

const inspection = z.object({
  Id: z.string().regex(CONTAINER_ID),
  Image: z.string().optional(),
  RestartCount: z.number().int().nonnegative().optional(),
  State: z.object({
    StartedAt: z.string().optional(),
    Status: z.string(),
    Health: z.object({ Status: z.string() }).nullish(),
  }),
  Config: z.object({ Labels: z.record(z.string(), z.string()).nullish() }),
});

async function inspect(docker: RecoveryDeps["docker"], ids: readonly string[]) {
  const { output } = await services.inspectListedContainers(ids, (some) =>
    docker(["container", "inspect", "--format", "{{json .}}", ...some]),
  );
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const { Id, State, Config, Image, RestartCount } = inspection.parse(JSON.parse(line));
      return {
        serviceId: Config.Labels?.["com.docker.compose.service"] ?? "",
        imageId: Image ?? null,
        restartCount: RestartCount,
        startedAt: State.StartedAt,
        configHash: Config.Labels?.["com.docker.compose.config-hash"] ?? null,
        revisionId:
          Config.Labels?.["com.docker.compose.project.config_files"]?.match(
            /\/(cfg1_[A-Za-z0-9_-]{43})\/[^/,]+$/,
          )?.[1] ?? null,
        reading: {
          containerId: Id,
          ...(State.StartedAt ? { startedAt: State.StartedAt } : {}),
          state: State.Status,
          ...(State.Health ? { health: State.Health.Status } : {}),
        } satisfies services.WatchdogReading,
      };
    });
}

/** The reading of each service with exactly one container in this Compose project. */
async function readServices(docker: RecoveryDeps["docker"]) {
  const ids = (
    await docker([
      "container",
      "ls",
      "--all",
      "--no-trunc",
      "--quiet",
      "--filter",
      `label=com.docker.compose.project=${services.STACK_PROJECT}`,
      "--filter",
      "label=com.docker.compose.oneoff=False",
    ])
  )
    .split(/\s+/)
    .filter(Boolean);
  const readings = new Map<string, Awaited<ReturnType<typeof inspect>>[number] | null>();
  for (const item of await inspect(docker, ids)) {
    const { serviceId } = item;
    if (!SERVICE_ID.test(serviceId)) continue;
    // Containers that cannot be told apart are never restarted.
    readings.set(serviceId, readings.has(serviceId) ? null : item);
  }
  return readings;
}

/**
 * One run of the service watchdog, as the host timer starts it once a minute.
 * It skips recovery while another run, an update, a restore or a backup holds
 * the host. A service is restarted when its container stays unhealthy after
 * it was healthy, at most three times an hour, never under a lease and never a
 * core service. The exact container is inspected again under the service's
 * lease and restarted only while it still runs unhealthy, so a stopped
 * container stays stopped. Each attempt is counted in the host's state file
 * before its receipt is written, and the receipt before the restart: without
 * the database it restarts nothing. Returns the services it restarted.
 */
export async function recoverDueServices(
  rootDir: string,
  deps: RecoveryDeps,
): Promise<"busy" | string[]> {
  const { infraDir } = repoPaths(rootDir);
  mkdirSync(join(infraDir, "state"), { recursive: true, mode: 0o700 });
  const lock = join(infraDir, LOCK_FILE);
  try {
    return await services.withRecoverableLock(
      lock,
      { purpose: "service-recovery", waitMs: 0 },
      async () => {
        if (!deps.registry && hostLeases(infraDir) === "busy") return "busy";
        const observed = await readServices(deps.docker).catch(() => null);
        if (deps.registry)
          await publishHostStatus(rootDir, await deps.registry(), observed, deps.docker);
        if (!observed) throw Error("Could not inspect service containers");
        const readings = Array.from(observed)
          .flatMap(([id, item]) => (item ? [[id, item.reading] as const] : []))
          .sort(([a], [b]) => a.localeCompare(b));
        const result = await recover(infraDir, deps, readings);
        if (deps.registry && result !== "busy") await checkForUpdates(rootDir);
        return result;
      },
    );
  } catch (error) {
    if (
      error instanceof services.LockBusyError &&
      (error.path === lock || error.path === `${lock}.reclaim`)
    )
      return "busy";
    throw error;
  }
}

async function recover(
  infraDir: string,
  deps: RecoveryDeps,
  readings: readonly (readonly [string, services.WatchdogReading])[],
): Promise<"busy" | string[]> {
  const now = deps.now ?? (() => new Date());
  const leases = hostLeases(infraDir);
  if (leases === "busy") return "busy";
  const policyOn = watchdogOn(infraDir);
  const state = readState(infraDir);
  let database = true;
  const record = async <T>(write: () => Promise<T>): Promise<T | null> => {
    if (!database) return null;
    try {
      return await write();
    } catch (error) {
      database = false;
      log.warn(`${(error as Error).message} No service is restarted until it is recorded.`);
      return null;
    }
  };

  if (state.open && (await record(() => deps.receipts.settleInterrupted())) !== null)
    state.open = false;
  const selected = await deps.services();
  const selectedIds = new Set(selected.map(({ id }) => id));
  const leased = services.watchdogDependentsOf(
    selected,
    new Set(leases.flatMap((lease) => lease.targets)),
  );

  for (const [serviceId, reading] of readings)
    state.services[serviceId] = services.observeWatchdogReading(
      state.services[serviceId],
      reading,
      now(),
    );
  writeState(infraDir, state);

  const restarted: string[] = [];
  for (const [serviceId, reading] of readings) {
    const entry = state.services[serviceId];
    if (!entry || !database) continue;
    const refusal = services.watchdogRefusal(
      {
        serviceId,
        selected: selectedIds.has(serviceId),
        leased: leased.has(serviceId),
        reading,
      },
      entry,
      policyOn,
      now(),
    );
    if (refusal !== null) continue;
    const { containerId } = reading;
    try {
      const done = await withHostTargets(
        { kind: "services.restart", targets: [serviceId], budgetMs: 10 * 60_000 },
        async () => {
          // An intentional stop takes this lease too, so the container still runs here.
          const [current] = await inspect(deps.docker, [containerId]);
          if (
            !reading.startedAt ||
            current?.startedAt !== reading.startedAt ||
            current.reading.state !== "running" ||
            current.reading.health !== "unhealthy"
          )
            return false;
          state.services[serviceId] = services.recordWatchdogAttempt(entry, now());
          state.open = true;
          writeState(infraDir, state);
          const receipt = await record(() => deps.receipts.begin(serviceId, containerId));
          if (receipt === null) return false;
          let ok = false;
          try {
            await deps.docker(["container", "restart", containerId]);
            ok = true;
          } finally {
            if ((await record(() => deps.receipts.settle(receipt, ok))) !== null) {
              state.open = false;
              writeState(infraDir, state);
            }
          }
          return true;
        },
      );
      if (done) restarted.push(serviceId);
    } catch (error) {
      if (!(error instanceof HostTargetsBusyError)) throw error;
    }
  }
  return restarted;
}

function literal(value: string, pattern: RegExp): string {
  if (!pattern.test(value)) throw Error("Invalid watchdog receipt value");
  return `'${value}'`;
}

const RECEIPTS = `type='service.restart' AND payload->>'initiator'='watchdog'`;
const FAILURE = "Could not record the watchdog restart in the database.";
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/;

/** Receipts written with fixed statements as the API database role, through `psql` in PostGIS. */
export function databaseReceipts(rootDir: string): WatchdogReceipts {
  const ctx = ctxFromRepo(rootDir);
  const query = (sql: string) => apiDatabaseQuery(ctx, sql, FAILURE);
  return {
    async settleInterrupted() {
      await query(`UPDATE public.admin_job SET status='failed', finished_at=now(),
        error='The watchdog was interrupted during this restart. Check the service.'
        WHERE ${RECEIPTS} AND status='running'`);
    },
    async begin(serviceId, containerId) {
      const id = await query(`INSERT INTO public.admin_job(type,status,payload,started_at)
        VALUES ('service.restart','running',jsonb_build_object('service',${literal(serviceId, SERVICE_ID)}::text,
          'initiator','watchdog','containerId',${literal(containerId, CONTAINER_ID)}::text),now())
        RETURNING id`);
      if (!UUID.test(id)) throw Error(FAILURE);
      return id;
    },
    async settle(id, ok) {
      await query(
        `UPDATE public.admin_job SET finished_at=now(), ${
          ok
            ? "status='succeeded'"
            : "status='failed', error='The container did not restart. Check the host log.'"
        } WHERE id=${literal(id, UUID)} AND ${RECEIPTS} AND status='running'`,
      );
    },
  };
}

/** The host's Docker, receipts and service selection. */
export type HostContainers = Awaited<ReturnType<typeof readServices>>;
export function hostRecoveryDeps(rootDir: string): RecoveryDeps {
  let loaded: ReturnType<typeof loadRegistryWithSelection> | undefined;
  const registry = async () => {
    loaded ??= loadRegistryWithSelection({ rootDir });
    return (await loaded).registry;
  };
  return {
    registry,
    docker: engineDocker,
    receipts: databaseReceipts(rootDir),
    services: async () => {
      return (await registry()).enabled().map(({ manifest }) => ({
        id: manifest.id,
        dependsOn: (manifest.container.dependsOn ?? []).map(({ service }) => service),
      }));
    },
  };
}
