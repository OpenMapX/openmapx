/** A release owns its database fence across attempts. The shorter host lease
 * belongs to a single launcher, and can be released while an update stays open. */
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { StoredLeaseRecord } from "@openmapx/core/build-artifacts";
import { executionRefSchema, type ReleaseOutcome } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { stackContainers } from "../release-helper/plan";
import { helperDocker } from "../release-helper/render";
import { cliAcquisitionOptions } from "./execution-deadline";
import { stagedApplies, stagedFenceIdentity } from "./host-apply-staging";
import { type HostReleaseFence, hostReleaseFence } from "./host-release-fence";

type StackContainer = Awaited<ReturnType<typeof stackContainers>>[number];

/**
 * Each container as an operator finds it with Docker: its short id, name and
 * state, and the configuration generation that created it. Without Docker's
 * answer, its id and generation alone.
 */
async function describeContainers(containers: readonly StackContainer[]): Promise<string> {
  const ids = containers.flatMap((container) => container.containerId ?? []);
  const inspected = new Map<string, { name: string; state: string }>();
  if (ids.length > 0) {
    try {
      const output = await helperDocker([
        "container",
        "inspect",
        "--format",
        "{{.Id}} {{.Name}} {{.State.Status}}",
        ...ids,
      ]);
      for (const line of output.split("\n")) {
        const [id, name, state] = line.trim().split(" ");
        if (id && name && state) inspected.set(id, { name: name.replace(/^\//, ""), state });
      }
    } catch {
      // Named by id and generation alone.
    }
  }
  return containers
    .map((container) => {
      const id = container.containerId?.slice(0, 12) ?? "without an id";
      const seen = container.containerId ? inspected.get(container.containerId) : undefined;
      const configuration = `configuration ${container.revisionId ?? "unknown"}`;
      return seen
        ? `${id} ${seen.name} (${seen.state}, ${configuration})`
        : `${id} (${configuration})`;
    })
    .join(", ");
}

/** Identify ambiguous containers without guessing which one owns the database. */
async function severalPostgis(containers: readonly StackContainer[]): Promise<Error> {
  return new Error(
    `Found more than one PostGIS container: ${await describeContainers(containers)}. Check each container's Compose project, configuration and database volume with docker container inspect. Retry only after confirming that a single container owns this installation's database.`,
  );
}

/** Recovery needs the database to check the original fence. Only an interrupted
 * PostGIS replacement permits starting it first, under the recovery lease. */
export async function restoreInterruptedPostgis(
  infraDir: string,
  from: string,
  committed: string | null,
  signal: AbortSignal,
  print: (line: string) => void,
): Promise<void> {
  signal.throwIfAborted();
  const revision = services.currentConfigurationGeneration(infraDir);
  if (!revision || (revision !== from && revision !== committed))
    throw new Error(
      "The current generation does not belong to this update. Check openmapx update status.",
    );
  const service = services.CORE_SERVICE_ID.postgis;
  const containers = (await stackContainers(infraDir)).filter((c) => c.serviceId === service);
  if (containers.length > 1) throw await severalPostgis(containers);
  const [container] = containers;
  if (container) {
    if (!container.containerId) throw new Error("Cannot identify the PostGIS container.");
    const status = (
      await helperDocker([
        "container",
        "inspect",
        "--format",
        "{{.State.Status}}",
        container.containerId,
      ])
    ).trim();
    if (status === "running") return;
    if (status !== "created" && status !== "exited")
      throw new Error("PostGIS is in an unexpected state. Check its container before retrying.");
  }
  const composePath = services.configurationGenerationComposeFile(infraDir, revision);
  const args = services.stackComposeArgs({ infraDir, composePath });
  if (services.currentConfigurationGeneration(infraDir) !== revision)
    throw new Error("The configuration generation changed before PostGIS could start.");
  signal.throwIfAborted();
  print("Starting PostGIS to verify the interrupted update's data admission fence.");
  await helperDocker([
    ...args,
    "up",
    "-d",
    "--no-deps",
    "--no-recreate",
    "--pull",
    "never",
    "--wait",
    "--wait-timeout",
    "90",
    service,
  ]);
}

/** Never issue a privileged query to a different Compose project's database. */
async function databaseFor(rootDir: string | undefined) {
  if (!rootDir) throw Error("A host release requires the root of its installation.");
  const postgis = (await stackContainers(join(rootDir, "infra", "docker"))).filter(
    (c) => c.serviceId === services.CORE_SERVICE_ID.postgis,
  );
  if (postgis.length > 1) throw await severalPostgis(postgis);
  if (postgis.length !== 1)
    throw Error(
      "Cannot identify this installation's PostGIS container. Check openmapx update status.",
    );
  return hostReleaseFence;
}

/** Routine data jobs, such as live traffic every two minutes, end within seconds. */
const BUSY_WAIT_MS = 60_000;
const BUSY_POLL_MS = 2_000;

export const releaseDataAdmission: HostReleaseFence = {
  /** A refused request changed nothing, so it is repeated while a job ends. */
  async prepare(input, cancel) {
    const until = Math.min(Date.now() + BUSY_WAIT_MS, input.owner.deadlineAt);
    const signal = AbortSignal.any(
      [cancel, cliAcquisitionOptions().signal].filter((source) => source !== undefined),
    );
    let refusal: unknown;
    do {
      try {
        return await (await databaseFor(input.rootDir)).prepare(input);
      } catch (error) {
        if ((error as { statusCode?: unknown }).statusCode !== 409) throw error;
        if (!refusal) console.log("Waiting for running data jobs to finish");
        refusal = error;
      }
      await delay(BUSY_POLL_MS, undefined, { signal }).catch(() => signal.throwIfAborted());
    } while (Date.now() < until);
    throw refusal;
  },
  async verify(input) {
    await (await databaseFor(input.rootDir)).verify(input);
  },
  async settle(input) {
    await (await databaseFor(input.rootDir)).settle(input);
  },
};

/** The helper writes progress before public status. It can throw between
 * those writes. A previous attempt's progress cannot settle the current one. */
export function recordedAttemptOutcome(infraDir: string, updateId: string, attemptId: string) {
  const progress = services.readReleaseProgress(infraDir, updateId);
  return progress?.attemptId === attemptId ? progress.outcome : null;
}

/** A partial or interrupted attempt leaves data jobs paused, including
 * during the next operator's image pulls and confirmation prompt. */
export async function settleReleaseData(
  fence: HostReleaseFence,
  rootDir: string,
  updateId: string,
  outcome: ReleaseOutcome | null,
) {
  if (outcome === null || outcome === "partial" || outcome === "unknown") return;
  await fence.settle({
    rootDir,
    updateId,
    outcome: outcome === "committed" ? "applied" : "contained",
  });
}

export function isHostReleaseLease(lease: StoredLeaseRecord): boolean {
  return (
    lease.owner.executor === "host-cli" &&
    ["release.apply", "release.finish", "release.revert"].includes(lease.ownerKind)
  );
}

/** For a command run outside the launcher, the operator confirms it stopped.
 * Its recorded progress, never a manually supplied outcome, determines whether
 * to reopen data admission. An unresolved update keeps its fence. */
export async function resolveReleaseData(infraDir: string, lease: StoredLeaseRecord) {
  const rootDir = dirname(dirname(infraDir));
  const staged = stagedApplies(infraDir).find((s) => s.attempt?.leaseId === lease.leaseId);
  if (staged?.attempt) {
    await releaseDataAdmission.settle({
      rootDir,
      updateId: staged.updateId,
      outcome: "unused",
      owner: executionRefSchema.parse(lease.owner),
      ...stagedFenceIdentity(staged.attempt),
    });
    return;
  }
  const update = services.listReleaseUpdates(infraDir)[0];
  if (!update) return;
  const attempt = services.newestReleaseAttempt(infraDir, update.updateId);
  if (attempt?.leaseId !== lease.leaseId) return;
  await settleReleaseData(
    releaseDataAdmission,
    rootDir,
    update.updateId,
    recordedAttemptOutcome(infraDir, update.updateId, attempt.attemptId),
  );
}
