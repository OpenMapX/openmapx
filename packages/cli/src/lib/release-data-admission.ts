/** A release owns its database fence across attempts. The shorter host lease
 * belongs to a single launcher, and can be released while an update stays open. */
import { dirname, join } from "node:path";
import type { StoredLeaseRecord } from "@openmapx/core/build-artifacts";
import { executionRefSchema, type ReleaseOutcome } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { stackContainers } from "../release-helper/plan";
import { helperDocker } from "../release-helper/render";
import { stagedApplies, stagedFenceIdentity } from "./host-apply-staging";
import { type HostReleaseFence, hostReleaseFence } from "./host-release-fence";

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
  if (containers.length > 1)
    throw new Error(
      "Found more than one PostGIS container. Verify which container owns the database before retrying.",
    );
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
  const containers = await stackContainers(join(rootDir, "infra", "docker"));
  if (containers.filter((c) => c.serviceId === services.CORE_SERVICE_ID.postgis).length !== 1)
    throw Error(
      "Cannot identify this installation's PostGIS container. Check openmapx update status.",
    );
  return hostReleaseFence;
}

export const releaseDataAdmission: HostReleaseFence = {
  async prepare(input) {
    await (await databaseFor(input.rootDir)).prepare(input);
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
  if (!update || update.maintenanceId !== null) return;
  const attempt = services.newestReleaseAttempt(infraDir, update.updateId);
  if (attempt?.leaseId !== lease.leaseId || attempt.launchedBy !== "host-cli") return;
  await settleReleaseData(
    releaseDataAdmission,
    rootDir,
    update.updateId,
    recordedAttemptOutcome(infraDir, update.updateId, attempt.attemptId),
  );
}
