/**
 * The replacement window of an update: the services the committed generation
 * changes are recreated from it one at a time, each waited for until Docker
 * reports it healthy, and then watched for a while together. Rolling back
 * recreates them from the original generation in the reverse order.
 */
import { services as coreServices } from "@openmapx/core/server";
import { z } from "zod";
import { type AttemptLease, type HelperClock, systemClock } from "./attempt";
import { stackContainers } from "./plan";
import type { ProgressWriter } from "./progress";
import { helperDocker } from "./render";

/** How long one recreated service with a healthcheck may take to become healthy. */
export const RELEASE_HEALTH_WAIT_MS = 300_000;
/** How long every replaced service is watched after the last one was verified. */
export const RELEASE_SOAK_MS = 60_000;

const POLL_MS = 2_000;
const SOAK_POLL_MS = 5_000;
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const AGENT = coreServices.CORE_SERVICE_ID.opsAgent;
const STATE_FORMAT =
  '{"id":{{json .Id}},"image":{{json .Image}},"restartCount":{{json .RestartCount}},"state":{{json .State}}}';

const containerStateSchema = z.object({
  id: z.string(),
  image: z.string().nullable().optional(),
  restartCount: z.number().int().nonnegative(),
  state: z.object({
    Status: z.string(),
    StartedAt: z.string().nullable().optional(),
    Health: z
      .object({
        Status: z.string(),
        Log: z
          .array(z.object({ Start: z.string(), ExitCode: z.number().int() }))
          .nullable()
          .optional(),
      })
      .nullable()
      .optional(),
  }),
});
type ContainerState = z.infer<typeof containerStateSchema>;

const isoAt = (ms: number) => new Date(ms).toISOString();

/** Docker's nanosecond times as milliseconds; NaN when unreadable. */
const timeOf = (value: string | null | undefined) => (value ? Date.parse(value) : Number.NaN);

/** The service's one container in the stack, or null when it has none. */
async function containerOf(serviceId: string): Promise<string | null> {
  const ids = (
    await helperDocker([
      "container",
      "ls",
      "--all",
      "--no-trunc",
      "--quiet",
      ...[
        `label=com.docker.compose.project=${coreServices.STACK_PROJECT}`,
        `label=com.docker.compose.service=${serviceId}`,
        "label=com.docker.compose.oneoff=False",
      ].flatMap((filter) => ["--filter", filter]),
    ])
  )
    .split(/\s+/)
    .filter(Boolean);
  if (ids.length > 1 || ids.some((id) => !CONTAINER_ID.test(id)))
    throw Error(`The containers of ${serviceId} cannot be told apart`);
  return ids[0] ?? null;
}

async function inspectState(containerId: string): Promise<ContainerState> {
  const state = containerStateSchema.parse(
    JSON.parse(
      (await helperDocker(["container", "inspect", "--format", STATE_FORMAT, containerId])).trim(),
    ),
  );
  if (state.id !== containerId) throw Error("Docker reported another container");
  return state;
}

/**
 * Recreates one service from a generation's compose file and waits, up to
 * {@link RELEASE_HEALTH_WAIT_MS}, while Docker reports its healthcheck as
 * `starting`. Returns its container's state and when it was verified: when
 * the wait saw it healthy, or its start for a service without a healthcheck.
 * Throws when the recreate fails, the container stops, or it does not become
 * healthy. `beforeEach` runs before the recreate and before every poll.
 */
async function recreateAndAwait(input: {
  infraDir: string;
  revisionId: string;
  serviceId: string;
  beforeEach: () => void;
  clock: HelperClock;
  signal?: AbortSignal;
}): Promise<{ state: ContainerState; verifiedAt: string }> {
  const { serviceId, clock } = input;
  const composePath = coreServices.configurationGenerationComposeFile(
    input.infraDir,
    input.revisionId,
  );
  input.beforeEach();
  // Every image was pulled and verified before; a missing one fails here.
  await helperDocker([
    ...coreServices.stackComposeArgs({ infraDir: input.infraDir, composePath }),
    "up",
    "-d",
    "--force-recreate",
    "--no-deps",
    "--pull",
    "never",
    serviceId,
  ]);
  const containerId = await containerOf(serviceId);
  if (!containerId) throw Error(`${serviceId} has no container after its recreate`);
  const until = clock.now() + RELEASE_HEALTH_WAIT_MS;
  for (;;) {
    input.beforeEach();
    const state = await inspectState(containerId);
    if (state.state.Status !== "running") throw Error(`${serviceId} is ${state.state.Status}`);
    const health = state.state.Health?.Status;
    if (health === undefined) {
      const started = timeOf(state.state.StartedAt);
      return { state, verifiedAt: isoAt(Number.isFinite(started) ? started : clock.now()) };
    }
    if (health === "healthy") return { state, verifiedAt: isoAt(clock.now()) };
    if (health !== "starting") throw Error(`${serviceId} is ${health}`);
    const left = until - clock.now();
    if (left <= 0)
      throw Error(`${serviceId} did not become healthy within ${RELEASE_HEALTH_WAIT_MS / 1000} s`);
    await clock.sleep(Math.min(POLL_MS, left), input.signal);
  }
}

/**
 * The services an update replaces: every service the generation enables
 * whose container's committed-form drift against it is not `current`, and the
 * release-pinned services it enables, in self-update order. A service whose
 * drift cannot be read (its container's creating generation is unknown or
 * gone) is included, because replacing it is the safe direction.
 */
export async function affectedServices(infraDir: string, revisionId: string): Promise<string[]> {
  const enabled = coreServices.readAppliedComposeServiceIds(infraDir, revisionId);
  const drift = await coreServices.serviceDrift(infraDir, await stackContainers(infraDir), {
    revisionId,
    readHashes: coreServices.composeConfigHashReader(helperDocker),
  });
  const pinned = new Set<string>(coreServices.RELEASE_PINNED_SERVICE_IDS);
  return coreServices.selfUpdateServiceOrder(
    enabled.filter((id) => pinned.has(id) || drift[id] !== "current"),
  );
}

/**
 * Recreates the services from the committed generation in self-update order,
 * the agent last: for each, a forward check, phase `recreate_attempted`, the
 * recreate and its health wait, then phase `verified`. Stops at the first
 * service that fails and names it. `replaced` lists the verified services.
 * The forward deadline or a cancel reached during a service's recreate or
 * health wait is no failure of that service: it throws, naming no service.
 */
export async function replaceServices(input: {
  infraDir: string;
  revisionId: string;
  serviceIds: readonly string[];
  lease: AttemptLease;
  progress: ProgressWriter;
  signal: AbortSignal;
  clock?: HelperClock;
}): Promise<{
  replaced: string[];
  verifiedAt: Readonly<Record<string, string>>;
  /** Each verified container's `RestartCount` when it was verified. */
  restartCounts: Readonly<Record<string, number>>;
  /** Each verified service's container. */
  containerIds: Readonly<Record<string, string>>;
  failed: string | null;
  message: string | null;
}> {
  const { lease, progress, signal } = input;
  const clock = input.clock ?? systemClock;
  const replaced: string[] = [];
  const verifiedAt: Record<string, string> = {};
  const restartCounts: Record<string, number> = {};
  const containerIds: Record<string, string> = {};
  let stopped = false;
  const forward = () => {
    try {
      lease.forward();
      signal.throwIfAborted();
    } catch (error) {
      stopped = true;
      throw error;
    }
  };
  progress.record({ phase: "replacing" });
  const order =
    input.serviceIds.length === 0 ? [] : coreServices.selfUpdateServiceOrder(input.serviceIds);
  for (const serviceId of order) {
    forward();
    progress.recordService(serviceId, "recreate_attempted");
    try {
      const verified = await recreateAndAwait({
        infraDir: input.infraDir,
        revisionId: input.revisionId,
        serviceId,
        beforeEach: forward,
        clock,
        signal,
      });
      verifiedAt[serviceId] = verified.verifiedAt;
      restartCounts[serviceId] = verified.state.restartCount;
      containerIds[serviceId] = verified.state.id;
      progress.recordService(serviceId, "verified", verified.state.image ?? null);
      replaced.push(serviceId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (stopped || signal.aborted)
        throw Error(`The attempt was stopped while ${serviceId} was replaced: ${message}`, {
          cause: error,
        });
      return { replaced, verifiedAt, restartCounts, containerIds, failed: serviceId, message };
    }
  }
  return { replaced, verifiedAt, restartCounts, containerIds, failed: null, message: null };
}

/**
 * The containers of services an earlier attempt verified, as a soak takes
 * them: each one's current container and `RestartCount`, verified now. A
 * service without a readable container is left out, so the soak fails it.
 */
export async function observeVerified(
  serviceIds: readonly string[],
  clock: HelperClock = systemClock,
): Promise<{
  verifiedAt: Record<string, string>;
  restartCounts: Record<string, number>;
  containerIds: Record<string, string>;
}> {
  const verifiedAt: Record<string, string> = {};
  const restartCounts: Record<string, number> = {};
  const containerIds: Record<string, string> = {};
  for (const serviceId of serviceIds) {
    let state: ContainerState;
    try {
      const containerId = await containerOf(serviceId);
      if (!containerId) continue;
      state = await inspectState(containerId);
    } catch {
      continue;
    }
    verifiedAt[serviceId] = isoAt(clock.now());
    restartCounts[serviceId] = state.restartCount;
    containerIds[serviceId] = state.id;
  }
  return { verifiedAt, restartCounts, containerIds };
}

/** Why a replaced service fails the soak, or null while it holds. */
async function soakProblem(
  serviceId: string,
  containerId: string,
  verifiedAt: string,
  restartCount: number | undefined,
): Promise<string | null> {
  let state: ContainerState;
  try {
    state = await inspectState(containerId);
  } catch {
    return `${serviceId}'s container is gone`;
  }
  if (state.state.Status !== "running") return `${serviceId} stopped`;
  if (restartCount !== undefined && state.restartCount !== restartCount)
    return `${serviceId} restarted`;
  const since = timeOf(verifiedAt);
  const failedProbe = (state.state.Health?.Log ?? []).some(
    (probe) => probe.ExitCode !== 0 && timeOf(probe.Start) > since,
  );
  return failedProbe ? `${serviceId} failed a healthcheck` : null;
}

/**
 * Records phase `soaking` and watches every replaced service for
 * {@link RELEASE_SOAK_MS}. A service fails on a failed probe that started
 * after it was verified (probes of its start period are older), on a changed
 * `RestartCount`, or when its container stops or is not the one verified. The
 * soak is forward work: `beforePoll` (the forward check) runs before every
 * poll and its refusal throws, as does a cancel.
 */
export async function soakServices(input: {
  infraDir: string;
  serviceIds: readonly string[];
  verifiedAt: Readonly<Record<string, string>>;
  restartCounts: Readonly<Record<string, number>>;
  /** The container each service was verified in. */
  containerIds: Readonly<Record<string, string>>;
  beforePoll: () => void;
  progress: ProgressWriter;
  signal: AbortSignal;
  soakMs?: number;
  clock?: HelperClock;
}): Promise<{ failed: string | null; message: string | null }> {
  const { signal } = input;
  const clock = input.clock ?? systemClock;
  input.progress.record({ phase: "soaking" });
  const containers = new Map<string, string>();
  for (const serviceId of input.serviceIds) {
    const containerId = await containerOf(serviceId);
    if (!containerId) return { failed: serviceId, message: `${serviceId} has no container` };
    if (containerId !== input.containerIds[serviceId])
      return { failed: serviceId, message: `${serviceId}'s container is not the one verified` };
    containers.set(serviceId, containerId);
  }
  const end = clock.now() + (input.soakMs ?? RELEASE_SOAK_MS);
  for (;;) {
    input.beforePoll();
    signal.throwIfAborted();
    for (const [serviceId, containerId] of containers) {
      const problem = await soakProblem(
        serviceId,
        containerId,
        input.verifiedAt[serviceId] ?? isoAt(clock.now()),
        input.restartCounts[serviceId],
      );
      if (problem) return { failed: serviceId, message: problem };
    }
    const left = end - clock.now();
    if (left <= 0) return { failed: null, message: null };
    await clock.sleep(Math.min(SOAK_POLL_MS, left), signal);
  }
}

/**
 * Recreates the services from the original generation `fromRevisionId`, which
 * must be current again, in reverse self-update order (the agent first),
 * waiting for each one's health. A service the original generation does not
 * define is stopped and removed through the committed generation's compose
 * file instead. Every effect is a restoring one: neither the forward deadline
 * nor a cancel interrupts it, so `signal` is not consulted. Continues past a
 * failed service and returns false when any failed.
 */
export async function rollbackServices(input: {
  infraDir: string;
  fromRevisionId: string;
  serviceIds: readonly string[];
  lease: AttemptLease;
  progress: ProgressWriter;
  signal: AbortSignal;
  clock?: HelperClock;
  /** The attempt's phase while it rolls back; null leaves the phase the caller recorded. */
  phase?: string | null;
}): Promise<boolean> {
  const { infraDir, lease, progress } = input;
  const clock = input.clock ?? systemClock;
  if (input.serviceIds.length === 0) return true;
  let original: Set<string>;
  try {
    original = new Set(coreServices.readAppliedComposeServiceIds(infraDir, input.fromRevisionId));
  } catch {
    return false;
  }
  const committed = progress.current.committedRevisionId;
  let restored = true;
  const phase = input.phase === undefined ? "rolling_back" : input.phase;
  if (phase !== null) progress.record({ phase });
  for (const serviceId of coreServices.selfUpdateServiceOrder(input.serviceIds).reverse()) {
    try {
      if (original.has(serviceId)) {
        lease.restoring();
        progress.recordService(serviceId, "rollback_attempted");
        const verified = await recreateAndAwait({
          infraDir,
          revisionId: input.fromRevisionId,
          serviceId,
          beforeEach: () => undefined,
          clock,
        });
        progress.recordService(serviceId, "rolled_back", verified.state.image ?? null);
      } else {
        if (committed === null) throw Error("The committed generation is not known");
        lease.restoring();
        progress.recordService(serviceId, "removal_attempted");
        await helperDocker([
          ...coreServices.stackComposeArgs({
            infraDir,
            composePath: coreServices.configurationGenerationComposeFile(infraDir, committed),
          }),
          "rm",
          "-sf",
          serviceId,
        ]);
        progress.recordService(serviceId, "removed", null);
      }
    } catch {
      restored = false;
      progress.recordService(serviceId, "rollback_failed");
    }
  }
  return restored;
}

/**
 * Recreates the agent from a generation's compose file and waits for its
 * health, so a working agent remains after an update that keeps the
 * committed generation. A restoring effect. Throws when it fails.
 */
export async function recreateAgentFromGeneration(input: {
  infraDir: string;
  revisionId: string;
  lease: AttemptLease;
  clock?: HelperClock;
}): Promise<void> {
  input.lease.restoring();
  await recreateAndAwait({
    infraDir: input.infraDir,
    revisionId: input.revisionId,
    serviceId: AGENT,
    beforeEach: () => undefined,
    clock: input.clock ?? systemClock,
  });
}

/** Whether the agent's container runs and, when it has a healthcheck, is healthy. */
export async function agentHealthy(): Promise<boolean> {
  try {
    const containerId = await containerOf(AGENT);
    if (!containerId) return false;
    const state = await inspectState(containerId);
    const health = state.state.Health?.Status;
    return state.state.Status === "running" && (health === undefined || health === "healthy");
  } catch {
    return false;
  }
}
