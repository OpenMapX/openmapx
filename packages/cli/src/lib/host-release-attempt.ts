/**
 * `openmapx update status`, `update finish` and `update revert`: the host's
 * way on from an open update, without the API. Finish and revert run the
 * candidate's release helper in this process, under a host lease on every
 * registered service, with an attempt file that names this launcher
 * container, so a later command can tell that a killed attempt is gone. A
 * finish that commits an update `update apply` started also applies the data
 * links it changed, under that lease. A host attempt killed after it closed
 * the update, such as while it applied those links, still holds its lease:
 * finish and revert take it over once its launcher container has stopped. So
 * they do for an `update apply` that stopped before it published its update,
 * which `update status` names (see `host-apply-staging.ts`).
 */

import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { isDeepStrictEqual } from "node:util";
import {
  leaseStoreDirectory,
  openLeaseStore,
  releaseLeaseSettlement,
  type StoredLeaseRecord,
} from "@openmapx/core/build-artifacts";
import {
  RELEASE_HELPER_BUDGET_MS,
  RELEASE_HELPER_CONTAINER_LABEL,
  type ReleaseAttemptRecord,
  type ReleaseMaintenance,
  type ReleaseOutcome,
  type ReleaseProgress,
  type ReleaseUpdateRecord,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import type { StorageStatus, Unavailable } from "@openmapx/core/storage";
import { execa } from "execa";
import { interruptedAttempt } from "../release-helper/attempt";
import { runFinishMode } from "../release-helper/finish";
import { runResolveMode } from "../release-helper/resolve";
import {
  generationImages,
  measureHelperStorage,
  revertConfirmation,
  revertRefusal,
  runRevertMode,
} from "../release-helper/revert";
import { assertValidBackupName, readBackupManifest, resolveBackupDir } from "./backup-common";
import { readMaintenanceRelease } from "./control-resolve";
import { cliProcessOptions } from "./execution-deadline";
import { stagedApplyLines, takeOverStoppedApplies } from "./host-apply-staging";
import {
  HOST_APPLY_LEASE_KIND,
  type HostAttemptLease,
  HostAttemptStillRunning,
  hostLeaseMatches,
  launcherContainerRunning,
  ownContainerId,
  takeOverDeadHostAttempt,
} from "./host-attempt-takeover";
import {
  currentHostLease,
  guidedSettlementFailure,
  leasedHostEffect,
  registeredServiceIds,
  withHostTargets,
} from "./host-effect";
import type { HostReleaseFence } from "./host-release-fence";
import { ensureComposeImages, ensureReferencedImages, imagePullRunner } from "./image-acquisition";
import {
  type LauncherContext,
  launcherContext,
  reexecInRelease,
  runningRelease,
} from "./launcher-reexec";
import { exitCommands, type OpenUpdateExits, openUpdateExits } from "./open-update-guard";
import {
  recordedAttemptOutcome,
  releaseDataAdmission,
  restoreInterruptedPostgis,
  settleReleaseData,
} from "./release-data-admission";
import { applyChangedDataLinks, applyCurrentDataLinks } from "./release-data-links";
import {
  ensureReleaseImage,
  type ReleaseImageDeps,
  releaseImageMismatchOf,
  releaseImageOps,
} from "./release-image-platform";

type Mode = "finish" | "revert";

/** How often a wait for another attempt names what it waits for. */
const WAIT_LOG_MS = 5 * 60_000;
const WAIT_POLL_MS = 5_000;
/**
 * How long a lease of the update may stay held while no helper of the update
 * runs: the agent settles it within moments of running, so a longer hold
 * means the agent is not working.
 */
export const AGENT_SETTLE_WAIT_MS = 10 * 60_000;
/** How long past its attempt's deadline a running helper is still waited for. */
export const HELPER_OVERRUN_WAIT_MS = 10 * 60_000;
/** Every image of a generation is pulled within this. */
const PULL_TIMEOUT_MS = 30 * 60_000;
const DOCKER_READ_MS = 15_000;

const OUTSIDE_LAUNCHER =
  "Running the checkout's release helper; production hosts use the launcher.";
const NO_CONTAINER_ID = "Cannot identify this launcher container; run openmapx control status";
const NO_REGISTRY_DIGEST =
  "This update's release has no registry digest; run the command from a checkout.";

/** What the host attempt does outside its own files; tests pass their own. */
export interface HostReleaseAttemptDeps extends ReleaseImageDeps {
  launcher(): LauncherContext | null;
  ownContainerId(): Promise<string | null>;
  imageIdOf(reference: string): Promise<string>;
  reexecInRelease: typeof reexecInRelease;
  /** The attempt ids that release helper containers counting as running name in their label. */
  runningHelperAttempts(): Promise<string[]>;
  agentContainerExists(): Promise<boolean>;
  /** Whether the stack's ops-agent container runs. */
  agentContainerRunning(): Promise<boolean>;
  /** Starts the agent from the current generation under a lease on it; its exit code. */
  startAgent(infraDir: string): Promise<number>;
  fence: HostReleaseFence;
  restorePostgis: typeof restoreInterruptedPostgis;
  serviceIds(): Promise<string[]>;
  generationImages(infraDir: string, revisionId: string): Promise<string[]>;
  generationRelease(infraDir: string, revisionId: string): services.ReleaseManifest | null;
  imagePresent(reference: string): Promise<boolean>;
  /** Makes `reference` of the instance at `infraDir` present. */
  pullImage(reference: string, signal: AbortSignal, infraDir: string): Promise<void>;
  storage(infraDir: string): Promise<StorageStatus | Unavailable>;
  revertRefusal: typeof revertRefusal;
  /** Whether the launcher container of a killed attempt still runs; Docker's answer by default. */
  containerRunning?: (id: string) => Promise<boolean>;
  /** The release part of the agent's record of a maintenance; undefined without one. */
  maintenanceRelease(
    infraDir: string,
    maintenanceId: string,
  ): Pick<ReleaseMaintenance, "updateId" | "outcome" | "hardlinks"> | null | undefined;
  /** Asks the operator; false without a terminal. */
  confirm(lines: readonly string[]): Promise<boolean>;
  runMode(
    mode: ReleaseAttemptRecord["mode"],
    input: {
      rootDir: string;
      attempt: ReleaseAttemptRecord;
      update: ReleaseUpdateRecord;
      signal: AbortSignal;
    },
  ): Promise<ReleaseOutcome>;
  /** Applies the current generation's data links under the held lease; a line saying what it did. */
  applyLinks: typeof applyCurrentDataLinks;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  now(): number;
}

async function dockerOutput(args: readonly string[], timeout = DOCKER_READ_MS): Promise<string> {
  const result = await execa("docker", [...args], {
    ...cliProcessOptions(timeout),
    env: services.composeEnvironment(),
    extendEnv: false,
  });
  return typeof result.stdout === "string" ? result.stdout : "";
}

/** The attempt ids running release helper containers name, as the agent reads them. */
export async function runningReleaseHelperAttempts(): Promise<string[]> {
  const listed = await dockerOutput([
    "container",
    "ls",
    "--all",
    "--no-trunc",
    "--filter",
    `label=${RELEASE_HELPER_CONTAINER_LABEL}`,
    "--format",
    `{{.Label "${RELEASE_HELPER_CONTAINER_LABEL}"}} {{.State}}`,
  ]);
  return listed
    .split("\n")
    .map((line) => line.trim().split(" "))
    .filter(
      ([attemptId, state]) => attemptId && services.releaseHelperContainerRunning(state ?? ""),
    )
    .map(([attemptId]) => attemptId as string);
}

/** Whether the stack has an ops-agent container, in any state. */
export async function agentContainerExists(): Promise<boolean> {
  const listed = await dockerOutput([
    "container",
    "ls",
    "--all",
    "--quiet",
    "--filter",
    `label=com.docker.compose.project=${services.STACK_PROJECT}`,
    "--filter",
    "label=com.docker.compose.service=ops-agent",
  ]);
  return listed.trim().length > 0;
}

/** Whether the stack's ops-agent container runs; a stopped or restarting one does not. */
export async function agentContainerRunning(): Promise<boolean> {
  const listed = await dockerOutput([
    "container",
    "ls",
    "--quiet",
    "--filter",
    `label=com.docker.compose.project=${services.STACK_PROJECT}`,
    "--filter",
    "label=com.docker.compose.service=ops-agent",
    "--filter",
    "status=running",
  ]);
  return listed.trim().length > 0;
}

/**
 * Starts the agent from the current generation's compose file, under a host
 * lease on `ops-agent`, so the agent observes and resolves what it launched.
 */
export async function startAgentContainer(infraDir: string): Promise<number> {
  const current = services.currentConfigurationGeneration(infraDir);
  if (current === null) throw new Error("No configuration generation is current");
  const composePath = services.configurationGenerationComposeFile(infraDir, current);
  return leasedHostEffect("release.agent-start", ["ops-agent"], async () => {
    await ensureComposeImages(["ops-agent"], {
      withDependencies: false,
      paths: { root: resolve(infraDir, "..", ".."), infraDir, composePath },
    });
    const result = await execa(
      "docker",
      [
        ...services.stackComposeArgs({ infraDir, composePath }),
        "up",
        "-d",
        "--no-deps",
        "ops-agent",
      ],
      {
        ...cliProcessOptions(),
        cwd: infraDir,
        env: services.composeEnvironment(),
        extendEnv: false,
        stdio: "inherit",
        reject: false,
      },
    );
    return result.exitCode ?? 1;
  });
}

/** The host's release platform, as Docker reports it, for a pull by digest. */
async function hostPlatform(): Promise<string> {
  const observed = (
    await dockerOutput(["info", "--format", "{{.OSType}}/{{.Architecture}}"])
  ).trim();
  if (observed === "linux/x86_64") return "linux/amd64";
  if (observed === "linux/aarch64") return "linux/arm64";
  return observed;
}

/**
 * Makes one image a generation lists present, pulling it for the host's
 * platform when missing, bounded by the pull bound. The registered service of
 * its repository decides the credentials: a community image, or one no
 * registered service names, is pulled without the host's. `infraDir` is the
 * instance whose generation lists it: its registry decides, and its
 * anonymous configuration is used.
 */
export async function pullGenerationImage(
  reference: string,
  signal: AbortSignal,
  infraDir: string,
): Promise<void> {
  const platform = await hostPlatform();
  await ensureReferencedImages([reference], {
    infraDir,
    platform,
    signal,
    run: (args, options) =>
      imagePullRunner(args, { ...options, timeoutMs: options.timeoutMs ?? PULL_TIMEOUT_MS }),
  });
}

/** Whether the host has the image `reference` names. */
export async function imagePresent(reference: string): Promise<boolean> {
  try {
    return /^sha256:[a-f0-9]{64}$/.test(
      (await dockerOutput(["image", "inspect", "--format", "{{.Id}}", reference])).trim(),
    );
  } catch {
    return false;
  }
}

async function confirmOnTerminal(lines: readonly string[]): Promise<boolean> {
  for (const line of lines) console.log(line);
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question("Type yes to continue: ");
    return answer.trim().toLowerCase() === "yes";
  } finally {
    prompt.close();
  }
}

const defaultDeps: HostReleaseAttemptDeps = {
  launcher: () => launcherContext(),
  ownContainerId: () => ownContainerId(),
  imageIdOf: async (reference) =>
    (await dockerOutput(["image", "inspect", "--format", "{{.Id}}", reference])).trim(),
  reexecInRelease,
  runningHelperAttempts: runningReleaseHelperAttempts,
  agentContainerExists,
  agentContainerRunning,
  startAgent: startAgentContainer,
  serviceIds: registeredServiceIds,
  generationImages,
  generationRelease: (infraDir, id) =>
    services.readGenerationRelease(infraDir, id)?.manifest ?? null,
  ...releaseImageOps,
  imagePresent,
  pullImage: pullGenerationImage,
  storage: measureHelperStorage,
  revertRefusal,
  maintenanceRelease: readMaintenanceRelease,
  confirm: confirmOnTerminal,
  runMode: (mode, input) =>
    mode === "finish"
      ? runFinishMode(input)
      : mode === "revert"
        ? runRevertMode(input)
        : mode === "resolve"
          ? runResolveMode(input)
          : Promise.reject(new Error(`A host attempt does not run ${mode}`)),
  fence: releaseDataAdmission,
  restorePostgis: restoreInterruptedPostgis,
  applyLinks: applyCurrentDataLinks,
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    }),
  now: () => Date.now(),
  print: (line) => console.log(line),
};

function withDefaults(deps: Partial<HostReleaseAttemptDeps>): HostReleaseAttemptDeps {
  return { ...defaultDeps, ...deps };
}

/** The outcome the newest attempt recorded, or null while it has none. */
function newestOutcome(infraDir: string, updateId: string): ReleaseOutcome | null {
  const attempt = services.newestReleaseAttempt(infraDir, updateId);
  return attempt === null ? null : recordedAttemptOutcome(infraDir, updateId, attempt.attemptId);
}

/** Which of finish and revert may end the update as its progress now stands. */
function exitsOf(infraDir: string, update: ReleaseUpdateRecord): OpenUpdateExits {
  let progress: ReleaseProgress | null;
  try {
    progress = services.readReleaseProgress(infraDir, update.updateId);
  } catch {
    progress = null;
  }
  return openUpdateExits(infraDir, { update, progress });
}

/** The leases named in the update's attempt files that an earlier host attempt did not take. */
function heldAttemptLeases(infraDir: string, updateId: string): StoredLeaseRecord[] {
  const attempts = services.listReleaseAttempts(infraDir, updateId);
  const named = new Set(
    attempts
      .filter((attempt) => attempt.launchedBy !== "host-cli")
      .map((attempt) => attempt.leaseId),
  );
  const store = openLeaseStore({ directory: leaseStoreDirectory(infraDir), purpose: "host-cli" });
  return store.list().filter((lease) => named.has(lease.leaseId));
}

/** What an operator does about a lease of the update that stays held. */
function leaseHint(lease: StoredLeaseRecord): string {
  return `Check it with openmapx update status and openmapx control status; once the operations agent runs and the lease is still held, end it with openmapx control resolve --op ${lease.owner.operationKey} --as committed|failed.`;
}

/**
 * Waits until no lease an agent or a maintenance took for the update is held
 * and no helper of the update runs. Gives up, naming what holds and what to
 * do, once a lease stays held for {@link AGENT_SETTLE_WAIT_MS} while no helper
 * runs, or a helper runs {@link HELPER_OVERRUN_WAIT_MS} past its attempt's
 * deadline.
 */
async function waitForOtherAttempts(
  infraDir: string,
  updateId: string,
  signal: AbortSignal,
  deps: HostReleaseAttemptDeps,
): Promise<void> {
  let namedAt: number | null = null;
  let heldWithoutHelperSince: number | null = null;
  for (;;) {
    signal.throwIfAborted();
    const leases = heldAttemptLeases(infraDir, updateId);
    const helper = services.releaseHelperRunning(
      infraDir,
      updateId,
      await deps.runningHelperAttempts(),
    );
    if (leases.length === 0 && !helper) return;
    const now = deps.now();
    if (helper) {
      heldWithoutHelperSince = null;
      const newest = services.newestReleaseAttempt(infraDir, updateId);
      const deadline = newest ? Date.parse(newest.deadlineAt) : Number.NaN;
      if (Number.isFinite(deadline) && now - deadline >= HELPER_OVERRUN_WAIT_MS)
        throw new Error(
          `A release helper of update ${updateId} still runs, past its deadline ${newest?.deadlineAt}. Check it with openmapx update status; once it has ended, run this command again.`,
        );
    } else {
      heldWithoutHelperSince ??= now;
      const [lease] = leases;
      if (lease && now - heldWithoutHelperSince >= AGENT_SETTLE_WAIT_MS)
        throw new Error(
          `${lease.ownerKind} ${lease.owner.operationKey} of update ${updateId} is still held, ${Math.round(AGENT_SETTLE_WAIT_MS / 60_000)} minutes after the last release helper of the update ended, so the operations agent did not settle it. ${leaseHint(lease)} Then run this command again.`,
        );
    }
    if (namedAt === null || now - namedAt >= WAIT_LOG_MS) {
      if (helper) deps.print(`A release helper of update ${updateId} runs; waiting until it ends.`);
      for (const lease of leases)
        deps.print(
          `Waiting for ${lease.ownerKind} ${lease.owner.operationKey} of update ${updateId} to end. ${leaseHint(lease)}`,
        );
      namedAt = now;
    }
    await deps.sleep(WAIT_POLL_MS, signal);
  }
}

/** The mode of the attempt a dead host attempt was, a resolve counting as the attempt it continued. */
function effectiveMode(
  infraDir: string,
  attempt: ReleaseAttemptRecord,
): ReleaseAttemptRecord["mode"] {
  if (attempt.mode !== "resolve") return attempt.mode;
  return interruptedAttempt(infraDir, attempt.updateId, attempt.attemptId).mode;
}

const UNREADABLE_IMAGES =
  "Could not read the images of the target configuration. Check the retained generation and Docker Compose before retrying.";

/** Verify the target generation before using its release pins with host credentials.
 * Unrelated images still follow their own credential policy. */
async function pullTargetImages(
  infraDir: string,
  revisionId: string,
  expectedDigest: string,
  signal: AbortSignal,
  deps: HostReleaseAttemptDeps,
) {
  let images: string[];
  try {
    images = await deps.generationImages(infraDir, revisionId);
  } catch {
    signal.throwIfAborted();
    // Let revert diagnose a missing backup or pruned generation first.
    return null;
  }
  const manifest = deps.generationRelease(infraDir, revisionId);
  if (!manifest || `sha256:${services.releaseManifestDigest(manifest)}` !== expectedDigest)
    throw new Error(
      "The target generation does not pin the recorded release. Check the update and the retained configuration.",
    );
  const pins = new Set(Object.values(manifest.images));
  const pinned = images.filter((reference) => pins.has(reference));
  let platform = "";
  if (pinned.length) {
    try {
      platform = await deps.releasePlatform();
    } catch (cause) {
      signal.throwIfAborted();
      throw new Error(
        "The host's platform could not be read, or no release is built for it. Check the Docker daemon and host architecture before retrying.",
        { cause },
      );
    }
  }
  const missing: string[] = [];
  for (const reference of images) {
    signal.throwIfAborted();
    const release = pins.has(reference);
    if (!release && (await deps.imagePresent(reference))) continue;
    let mismatch: string | null = null;
    try {
      if (release) mismatch = await ensureReleaseImage(reference, platform, signal, deps);
      else {
        deps.print(`Pulling ${reference}`);
        await deps.pullImage(reference, signal, infraDir);
        if (!(await deps.imagePresent(reference))) missing.push(reference);
      }
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(
        `The image ${reference} could not be pulled, so the update was left as it is: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (mismatch)
      throw new Error(`The image ${reference} cannot be used for recovery: ${mismatch}.`);
  }
  return { missing, pinned, platform };
}

/**
 * The warning of a return to the generation `revisionId` when `.env` changed
 * since it was applied, with the variable names added and removed; none when
 * it did not change. `.env` itself is never restored.
 */
export function environmentWarning(infraDir: string, revisionId: string): string[] {
  let difference: ReturnType<typeof services.environmentDifference>;
  try {
    difference = services.environmentDifference(infraDir, revisionId);
  } catch {
    return [
      "Whether `.env` changed since the previous release's configuration was applied cannot be read. The services will start with today's `.env`.",
    ];
  }
  if (!difference.changed) return [];
  const lines = [
    "`.env` has changed since this configuration was applied. The services will start with today's `.env`.",
  ];
  if (difference.added.length) lines.push(`Added since: ${difference.added.join(", ")}`);
  if (difference.removed.length) lines.push(`Removed since: ${difference.removed.join(", ")}`);
  return lines;
}

/** The checks and the confirmation before a revert's lease is taken. */
async function prepareRevert(
  infraDir: string,
  update: ReleaseUpdateRecord,
  progress: ReleaseProgress | null,
  input: { yes: boolean; signal: AbortSignal },
  missingImages: string[] | null,
  deps: HostReleaseAttemptDeps,
): Promise<void> {
  const restored = services.earlierRevertStep(infraDir, update.updateId, progress) >= 4;
  const refusal = deps.revertRefusal({
    infraDir,
    update,
    missingImages: missingImages ?? [],
    storage: await deps.storage(infraDir),
    now: new Date(deps.now()),
    restored,
  });
  if (refusal !== null)
    throw new Error(`The revert was refused (${refusal.code}): ${refusal.message}`);
  if (missingImages === null) throw new Error(UNREADABLE_IMAGES);
  if (input.yes) return;
  const lines = [`This returns the instance to ${update.from.releaseId}.`];
  if (!restored && update.backupId !== null) {
    assertValidBackupName(update.backupId);
    const manifest = readBackupManifest(
      join(resolveBackupDir(dirname(dirname(infraDir)), update.backupId), "manifest.json"),
    );
    lines.push(revertConfirmation(manifest));
  }
  lines.push(...environmentWarning(infraDir, update.from.revisionId));
  if (!(await deps.confirm(lines)))
    throw new Error(
      "The revert was not confirmed; nothing was changed. Pass --yes to skip the question.",
    );
}

/**
 * Finishes or reverts the open update `updateId` in this process. Waits for
 * the agent's attempts first, takes over the lease of a killed host attempt,
 * makes the target generation's images present, then runs the attempt under
 * a 24-hour host lease on every registered service. Returns the outcome; an
 * update that closed while this waited returns the outcome it closed with.
 */
export async function runHostReleaseAttempt(
  input: { infraDir: string; updateId: string; mode: Mode; yes: boolean; signal: AbortSignal },
  partial: Partial<HostReleaseAttemptDeps> = {},
): Promise<ReleaseOutcome> {
  const deps = withDefaults(partial);
  const { infraDir, updateId, mode, signal } = input;
  const rootDir = dirname(dirname(infraDir));
  let launcherContainerId: string | null = null;
  if (deps.launcher() !== null) {
    launcherContainerId = await deps.ownContainerId();
    if (launcherContainerId === null) throw new Error(NO_CONTAINER_ID);
  }
  const helperRunning = async () => {
    const running = await deps.runningHelperAttempts();
    return (id: string) => services.releaseHelperRunning(infraDir, id, running);
  };
  // Throws when an update record that may be the newest cannot be read.
  services.openReleaseUpdate(infraDir);
  const newest = services.listReleaseUpdates(infraDir)[0];
  if (newest?.updateId !== updateId) throw new Error(`Update ${updateId} is not the newest update`);
  // A killed host attempt holds every service, the agent's included, until
  // its lease is taken over: first, so that the agent can start.
  const killedOutcome = newestOutcome(infraDir, updateId);
  const killed = deadHostAttempt(infraDir, updateId, killedOutcome);
  const tookOver =
    killed !== null && (await takeOverDeadAttempt(infraDir, newest, killed, killedOutcome, deps));
  // A stopped agent settles nothing: start it, as a missing one is created,
  // so it releases the maintenance this attempt would otherwise wait for. An
  // update that only host commands ran has neither, so nothing waits for it.
  if (!hostOnlyUpdate(infraDir, newest) && !(await deps.agentContainerRunning())) {
    deps.print(
      (await deps.agentContainerExists())
        ? "The operations agent is not running; starting it from the current configuration."
        : "No operations agent container exists; starting it from the current configuration.",
    );
    if ((await deps.startAgent(infraDir)) !== 0)
      throw new Error("The operations agent could not be started; nothing else was changed.");
  }
  await waitForOtherAttempts(infraDir, updateId, signal, deps);
  const open = services.openReleaseUpdate(infraDir, { helperRunning: await helperRunning() });
  const recorded = newestOutcome(infraDir, updateId);
  const dead = deadHostAttempt(infraDir, updateId, recorded);
  if (open?.update.updateId !== updateId) {
    // An attempt killed after it closed the update still holds every service.
    const closedByKilled =
      (dead !== null && (await takeOverDeadAttempt(infraDir, newest, dead, recorded, deps))) ||
      tookOver;
    const outcome = recorded ?? "unknown";
    deps.print(`Update ${updateId} is no longer open; it ended ${outcome}.`);
    // Killed between its commit and its data links, a host attempt left
    // them to the operator: no maintenance owes them.
    if (closedByKilled && outcome === "committed" && newest.maintenanceId === null)
      deps.print(
        "The interrupted attempt may not have applied the update's data links: run openmapx data link.",
      );
    return outcome;
  }
  const { update, progress } = open;
  const previous = services.newestReleaseAttempt(infraDir, updateId);
  if (mode === "finish" && services.releaseRevertRequired(infraDir, updateId, progress)) {
    throw new Error(
      `A revert of ${updateId} was interrupted; run openmapx update revert to continue it.`,
    );
  }
  // A dead attempt of the requested mode continues as resolve would; one of
  // the other mode only gives up its lease.
  const resolve = dead !== null && recorded === null && effectiveMode(infraDir, dead) === mode;
  if (dead) await takeOverDeadAttempt(infraDir, newest, dead, recorded, deps);
  // The newest attempt may have left no progress. Finish reads the last
  // committed generation even if an earlier attempt recorded it.
  const target =
    mode === "revert"
      ? update.from.revisionId
      : services.readReleaseProgress(infraDir, updateId)?.committedRevisionId;
  const images = target
    ? await pullTargetImages(
        infraDir,
        target,
        mode === "revert" ? update.from.manifestDigest : update.to.manifestDigest,
        signal,
        deps,
      )
    : null;
  if (mode === "revert")
    await prepareRevert(infraDir, update, progress, input, images?.missing ?? null, deps);
  else if (target && !images) throw new Error(UNREADABLE_IMAGES);
  else if (images?.missing.length)
    throw new Error(
      `These images are not on the host after their pull: ${images.missing.join(", ")}`,
    );
  const attemptId = randomUUID();
  const targets = await deps.serviceIds();
  const { outcome, links } = await withHostTargets<{ outcome: ReleaseOutcome; links: string[] }>(
    {
      kind: `release.${mode}`,
      targets,
      budgetMs: RELEASE_HELPER_BUDGET_MS,
      releaseUpdateId: updateId,
      settlementOf: async (owner, result) => {
        const outcome = result?.outcome ?? recordedAttemptOutcome(infraDir, updateId, attemptId);
        if (update.maintenanceId === null) {
          try {
            await settleReleaseData(deps.fence, rootDir, updateId, outcome);
          } catch (error) {
            deps.print(
              `The update recorded ${outcome}, but data jobs are still paused and this attempt keeps the services. Run openmapx update status; once this launcher has stopped, restore database access and run openmapx update finish. It only releases the services of the closed update.`,
            );
            throw guidedSettlementFailure(error);
          }
          if (!result && outcome === "committed")
            deps.print(
              "The update recorded committed before reporting failed. Run openmapx update status, then openmapx data link.",
            );
        }
        return releaseLeaseSettlement(owner, {
          updateId,
          attemptId,
          outcome: outcome ?? "unknown",
        });
      },
    },
    async () => {
      const held = currentHostLease();
      if (!held) throw new Error("The host attempt holds no lease");
      const current = services.openReleaseUpdate(infraDir, {
        helperRunning: await helperRunning(),
      });
      if (
        !current ||
        !isDeepStrictEqual(current, open) ||
        !isDeepStrictEqual(services.newestReleaseAttempt(infraDir, updateId), previous) ||
        (mode === "finish" && services.releaseRevertRequired(infraDir, updateId, current.progress))
      ) {
        throw new Error(
          "The update changed during preparation. Run openmapx update status before retrying.",
        );
      }
      if (images) {
        // The confirmation may have been open while Docker's cached platform changed.
        for (const reference of images.pinned) {
          signal.throwIfAborted();
          const mismatch = await releaseImageMismatchOf(reference, images.platform, deps);
          if (mismatch)
            throw new Error(`The image ${reference} cannot be used for recovery: ${mismatch}.`);
        }
      }
      if (update.maintenanceId === null) {
        if (
          progress?.services.some(
            (entry) =>
              entry.id === services.CORE_SERVICE_ID.postgis &&
              ["recreate_attempted", "rollback_attempted", "rollback_failed"].includes(entry.phase),
          )
        ) {
          await deps.restorePostgis(
            infraDir,
            update.from.revisionId,
            progress.committedRevisionId,
            signal,
            deps.print,
          );
        }
        signal.throwIfAborted();
        await deps.fence.verify({ rootDir, updateId, manifestDigest: update.to.manifestDigest });
      }
      const attempt: ReleaseAttemptRecord = {
        version: 1,
        updateId,
        attemptId,
        mode: resolve ? "resolve" : mode,
        leaseId: held.leaseId,
        leaseChild: null,
        deadlineAt: new Date(held.owner.deadlineAt).toISOString(),
        launchedBy: "host-cli",
        launcherContainerId,
      };
      services.writeReleaseRecordAtomically(
        join(
          services.releaseUpdateDirectory(infraDir, updateId),
          `attempt-${services.nextAttemptNumber(infraDir, updateId)}.json`,
        ),
        attempt,
      );
      const outcome = await deps.runMode(attempt.mode, { rootDir, attempt, update, signal });
      // An update `update apply` started has no maintenance whose data links
      // the agent or converge apply: the finish that commits it applies them
      // under its lease, as the apply does when it commits.
      const links =
        mode === "finish" && outcome === "committed" && update.maintenanceId === null
          ? await applyChangedDataLinks(rootDir, update, deps.applyLinks)
          : [];
      return { outcome, links };
    },
  );
  for (const line of links) deps.print(line);
  // A maintenance that ended partial or unknown before its data links leaves
  // them owed on its record; converge applies them, this process does not.
  if (mode === "finish" && outcome === "committed" && linksOwed(infraDir, update, deps))
    deps.print(
      "The update still needs its data links. Run openmapx system converge on this host to apply them.",
    );
  return outcome;
}

/** Whether the update's maintenance ended partial or unknown without applying its data links. */
function linksOwed(
  infraDir: string,
  update: ReleaseUpdateRecord,
  deps: HostReleaseAttemptDeps,
): boolean {
  if (update.maintenanceId === null) return false;
  let release: ReturnType<HostReleaseAttemptDeps["maintenanceRelease"]>;
  try {
    release = deps.maintenanceRelease(infraDir, update.maintenanceId);
  } catch {
    return false;
  }
  return (
    release?.updateId === update.updateId &&
    (release.outcome === "partial" || release.outcome === "unknown") &&
    release.hardlinks === null
  );
}

/**
 * Whether only host commands ran the update: `update apply` started it, with
 * no maintenance, and no agent launched an attempt of it. Nothing of such an
 * update waits for the agent. Throws when an attempt cannot be read.
 */
function hostOnlyUpdate(infraDir: string, update: ReleaseUpdateRecord): boolean {
  return (
    update.maintenanceId === null &&
    update.apiJobId === null &&
    services
      .listReleaseAttempts(infraDir, update.updateId)
      .every((attempt) => attempt.launchedBy === "host-cli")
  );
}

/**
 * A killed host attempt of the update: it recorded no outcome, or it did and
 * was killed before it released its lease.
 */
function deadHostAttempt(
  infraDir: string,
  updateId: string,
  recorded: ReleaseOutcome | null,
): ReleaseAttemptRecord | null {
  const newest = services.newestReleaseAttempt(infraDir, updateId);
  if (newest?.launchedBy !== "host-cli") return null;
  if (recorded === null) return newest;
  const store = openLeaseStore({ directory: leaseStoreDirectory(infraDir), purpose: "host-cli" });
  return store.get(newest.leaseId) !== undefined ? newest : null;
}

/** The host lease kinds of each attempt mode: a resolve continues a finish or a revert under that command's lease. */
const ATTEMPT_LEASE_KINDS: Readonly<Record<ReleaseAttemptRecord["mode"], readonly string[]>> = {
  apply: [HOST_APPLY_LEASE_KIND],
  finish: ["release.finish"],
  revert: ["release.revert"],
  resolve: ["release.finish", "release.revert"],
};

/** The host lease a host attempt recorded that it took. */
function attemptLease(attempt: ReleaseAttemptRecord): HostAttemptLease {
  return {
    ownerKinds: ATTEMPT_LEASE_KINDS[attempt.mode],
    deadlineAt: Date.parse(attempt.deadlineAt),
  };
}

/** Whether a recorded outcome closed the update: any but partial and unknown. */
function closingOutcome(recorded: ReleaseOutcome | null): recorded is ReleaseOutcome {
  return recorded !== null && recorded !== "partial" && recorded !== "unknown";
}

/**
 * The `control resolve` that ends the lease of a host attempt nothing can
 * check: as failed while the update is open, so that a finish or a revert
 * continues it; otherwise as the outcome it recorded, followed by the data
 * links a committed update without a maintenance may still owe.
 */
function resolveCommand(
  operationKey: string,
  update: ReleaseUpdateRecord,
  recorded: ReleaseOutcome | null,
): string {
  const command = `openmapx control resolve --op ${operationKey} --as`;
  if (!closingOutcome(recorded)) return `${command} failed`;
  if (recorded === "contained" || recorded === "rolled_back") return `${command} failed`;
  return recorded === "committed" && update.maintenanceId === null
    ? `${command} committed, then openmapx data link`
    : `${command} committed`;
}

/**
 * Settles and releases a killed host attempt's lease with the outcome it
 * recorded; whether it took it over, which a lease already gone needs not.
 * Only the lease the attempt took is taken over, and only once its launcher
 * container has stopped. The attempt may have recorded more between the read
 * of `recorded` and Docker's answer: once the container is seen stopped, the
 * update, its newest attempt and that attempt's outcome are read again, and
 * any change leaves the lease and data admission as they are, so that the
 * next run settles what the attempt ended with.
 */
async function takeOverDeadAttempt(
  infraDir: string,
  update: ReleaseUpdateRecord,
  dead: ReleaseAttemptRecord,
  recorded: ReleaseOutcome | null,
  deps: HostReleaseAttemptDeps,
): Promise<boolean> {
  let taken: Awaited<ReturnType<typeof takeOverDeadHostAttempt>>;
  try {
    taken = await takeOverDeadHostAttempt({
      infraDir,
      leaseId: dead.leaseId,
      launcherContainerId: dead.launcherContainerId,
      attemptLease: attemptLease(dead),
      beforeRelease: async (lease) => {
        const key = lease.owner.operationKey;
        if (
          services.listReleaseUpdates(infraDir)[0]?.updateId !== update.updateId ||
          !isDeepStrictEqual(services.newestReleaseAttempt(infraDir, update.updateId), dead)
        )
          throw new Error(
            `Update ${update.updateId} changed while this command checked the interrupted attempt ${key}, so nothing was changed. Run openmapx update status before retrying.`,
          );
        const now = newestOutcome(infraDir, update.updateId);
        if (now !== recorded) {
          const changed = `The interrupted ${dead.mode} attempt ${key} of update ${update.updateId} recorded ${now ?? "no outcome"} while this command checked that its launcher container ${dead.launcherContainerId} had stopped, so nothing was changed.`;
          throw new Error(
            closingOutcome(now)
              ? `${changed} Run openmapx update finish again; it only releases the services of the closed update.`
              : `${changed} Run openmapx update status, then ${exitCommands(exitsOf(infraDir, update))}.`,
          );
        }
        if (update.maintenanceId === null)
          await settleReleaseData(
            deps.fence,
            dirname(dirname(infraDir)),
            update.updateId,
            recorded,
          );
      },
      ...(deps.containerRunning ? { containerRunning: deps.containerRunning } : {}),
      settlement: (owner) =>
        releaseLeaseSettlement(owner, {
          updateId: update.updateId,
          attemptId: dead.attemptId,
          outcome: recorded ?? "unknown",
        }),
    });
  } catch (error) {
    if (!(error instanceof HostAttemptStillRunning)) throw error;
    const attempt = `The ${dead.mode} attempt ${error.operationKey} of update ${update.updateId}`;
    throw new Error(
      error.containerId === null
        ? `${attempt} was started outside the launcher, so OpenMapX cannot check whether it still runs. When no other openmapx command runs on this host, run ${resolveCommand(error.operationKey, update, recorded)}${closingOutcome(recorded) ? "." : `, then ${exitCommands(exitsOf(infraDir, update))}.`}`
        : `${attempt} still runs in launcher container ${error.containerId}${recorded === null ? "" : ` after it recorded ${recorded}`}. Wait for it to end, then run openmapx update status.`,
    );
  }
  if (taken.tookOver)
    deps.print(`Took over the lease of the interrupted attempt ${taken.operationKey}`);
  return taken.tookOver;
}

/**
 * `update finish` and `update revert`: under a launcher that runs another
 * release than the update's candidate, re-runs the command in the
 * candidate's release; otherwise runs the attempt here. The exit code is 0
 * once the update is closed.
 */
export async function runHostUpdateCommand(
  input: {
    infraDir: string;
    mode: Mode;
    yes: boolean;
    argv: readonly string[];
    signal: AbortSignal;
  },
  partial: Partial<HostReleaseAttemptDeps> = {},
): Promise<number> {
  const deps = withDefaults(partial);
  const { infraDir } = input;
  try {
    const running = await deps.runningHelperAttempts();
    const open = services.openReleaseUpdate(infraDir, {
      helperRunning: (id) => services.releaseHelperRunning(infraDir, id, running),
    });
    const update =
      open?.update ??
      (() => {
        const newest = services.listReleaseUpdates(infraDir)[0];
        // A helper of the newest update still runs: the attempt waits for it.
        return newest && services.releaseHelperRunning(infraDir, newest.updateId, running)
          ? newest
          : undefined;
      })();
    if (!update) {
      // A host attempt killed after it closed the update, such as while it
      // applied the data links after its commit, still holds every service.
      const newest = services.listReleaseUpdates(infraDir)[0];
      if (
        !newest ||
        !deadHostAttempt(infraDir, newest.updateId, newestOutcome(infraDir, newest.updateId))
      ) {
        // So does an update apply that stopped before it published its update.
        const staged = await takeOverStoppedApplies({
          infraDir,
          fence: deps.fence,
          ...(deps.containerRunning ? { containerRunning: deps.containerRunning } : {}),
          print: deps.print,
        });
        if (staged.stillHeld.length > 0) throw new Error(staged.stillHeld.join("\n"));
        if (staged.tookOver) return 0;
        deps.print("No update is open.");
        return 1;
      }
      // Only its lease is taken over: the release running here does that.
      await runHostReleaseAttempt(
        {
          infraDir,
          updateId: newest.updateId,
          mode: input.mode,
          yes: input.yes,
          signal: input.signal,
        },
        deps,
      );
      return services.openReleaseUpdate(infraDir)?.update.updateId === newest.updateId ? 1 : 0;
    }
    const context = deps.launcher();
    if (context === null) deps.print(OUTSIDE_LAUNCHER);
    else if (!(await runningRelease(update, context, deps.imageIdOf))) {
      if (context.release !== null)
        throw new Error(
          `This launcher already runs release ${context.release}, not the update's candidate ${update.to.manifestDigest}; nothing was re-executed.`,
        );
      if (update.to.ociDigest === null) throw new Error(NO_REGISTRY_DIGEST);
      return await deps.reexecInRelease(update.to.ociDigest, input.argv, {
        manifestDigest: update.to.manifestDigest,
        signal: input.signal,
      });
    }
    const outcome = await runHostReleaseAttempt(
      {
        infraDir,
        updateId: update.updateId,
        mode: input.mode,
        yes: input.yes,
        signal: input.signal,
      },
      deps,
    );
    deps.print(`The ${input.mode} of update ${update.updateId} ended ${outcome}.`);
    const after = services.openReleaseUpdate(infraDir);
    if (after?.update.updateId === update.updateId) {
      deps.print("The update is still open: run openmapx update status.");
      return 1;
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

function describeLease(lease: StoredLeaseRecord): string {
  return `${lease.ownerKind} ${lease.owner.operationKey} holds ${lease.targets.join(", ")}: openmapx control resolve --op ${lease.owner.operationKey} --as committed|failed`;
}

/** Only a successful lookup can establish that a host attempt lost its lease. */
function hostAttemptLease(
  infraDir: string,
  updateId: string,
): { attempt: ReleaseAttemptRecord; lease: StoredLeaseRecord | null } | null {
  const attempt = services.newestReleaseAttempt(infraDir, updateId);
  if (attempt?.launchedBy !== "host-cli") return null;
  const lease = openLeaseStore({
    directory: leaseStoreDirectory(infraDir),
    purpose: "host-cli",
  }).get(attempt.leaseId);
  if (!lease) return { attempt, lease: null };
  return hostLeaseMatches(lease, attemptLease(attempt)) ? { attempt, lease } : null;
}

/** The launcher observation only belongs to the attempt whose lease we inspected. */
export async function inspectHostAttempt(
  infraDir: string,
  updateId: string,
  containerRunning = launcherContainerRunning,
) {
  const held = hostAttemptLease(infraDir, updateId);
  if (!held) return null;
  if (!held.lease) return { attempt: held.attempt, lease: null, state: null };
  const container = held.attempt.launcherContainerId;
  let state: "running" | "stopped" | "outside" | "unknown" = "outside";
  if (container !== null) {
    try {
      state = (await containerRunning(container)) ? "running" : "stopped";
    } catch {
      state = "unknown";
    }
    const latest = hostAttemptLease(infraDir, updateId);
    if (!latest?.lease || latest.attempt.attemptId !== held.attempt.attemptId) return null;
  }
  return { attempt: held.attempt, lease: held.lease, state };
}

/** Show the newest host attempt's lease and defer recovery while its launcher may still be running. */
async function hostAttemptLines(
  infraDir: string,
  update: ReleaseUpdateRecord,
  deps: HostReleaseAttemptDeps,
): Promise<{ lines: string[]; deferRecovery: boolean }> {
  const held = await inspectHostAttempt(infraDir, update.updateId, deps.containerRunning);
  if (!held?.lease) return { lines: [], deferRecovery: false };
  const { attempt, lease, state } = held;
  const key = lease.owner.operationKey;
  const container = attempt.launcherContainerId;
  const recorded = newestOutcome(infraDir, update.updateId);
  const resolve = resolveCommand(key, update, recorded);
  const deferRecovery = state === "running" || state === "unknown";
  if (!closingOutcome(recorded)) {
    const exits = exitsOf(infraDir, update);
    const takeOver =
      exits.finish && exits.revert
        ? "update finish and update revert take over its lease"
        : `update ${exits.finish ? "finish" : "revert"} takes over its lease`;
    return {
      deferRecovery,
      lines: [
        {
          running: `It still runs in launcher container ${container}; wait for it to end before finishing or reverting.`,
          stopped: `Its launcher container ${container} has stopped: ${takeOver}.`,
          outside: `It was started outside the launcher, so OpenMapX cannot check whether it still runs. When no other openmapx command runs on this host, end it with ${resolve}.`,
          unknown: `Docker cannot say whether its launcher container ${container} still runs.`,
        }[state],
      ],
    };
  }
  const its = `Its ${attempt.mode} attempt ${key}`;
  return {
    deferRecovery,
    lines: [
      {
        running: `${its} still runs in launcher container ${container} and holds the services until it ends.`,
        stopped: `${its} still holds the services, but its launcher container ${container} has stopped: run openmapx update finish to take over its lease; it only releases the services of the closed update.`,
        outside: `${its} still holds the services and was started outside the launcher, so OpenMapX cannot check whether it still runs. When no other openmapx command runs on this host, run ${resolve}.`,
        unknown: `${its} still holds the services. Docker cannot say whether its launcher container ${container} still runs.`,
      }[state],
    ],
  };
}

/**
 * What `update status` prints: the update's releases, its outcome and phase,
 * whether a host attempt that still holds its lease runs, the failed service
 * with the helper's message, the backup a revert returns to, every lease of
 * another operation that would make finish or revert wait or refuse, whether
 * an agent container exists, and the commands that may end it: none while a
 * host launcher may still run, only revert once a revert was interrupted, revert
 * only with a pre-update backup. Without an open update,
 * the last update and whether the host attempt that closed it still holds
 * its lease. Either way, each `update apply` that holds its lease without
 * having published its update, and whether its launcher container runs.
 */
export async function describeOpenUpdate(
  infraDir: string,
  partial: Partial<
    Pick<
      HostReleaseAttemptDeps,
      "runningHelperAttempts" | "agentContainerExists" | "containerRunning"
    >
  > = {},
): Promise<string[]> {
  const deps = withDefaults(partial);
  const open = services.openReleaseUpdate(infraDir);
  const staged = () => stagedApplyLines(infraDir, deps.containerRunning);
  if (!open) {
    const last = services.readLastReleaseUpdate(infraDir);
    const newest = services.listReleaseUpdates(infraDir)[0];
    return [
      "No update is open.",
      ...(last
        ? [
            `The last update ${last.updateId}, ${last.fromRelease} to ${last.toRelease}, ended ${last.outcome ?? "without a recorded outcome"}.`,
            ...(newest?.updateId === last.updateId
              ? (await hostAttemptLines(infraDir, newest, deps)).lines
              : []),
          ]
        : []),
      ...(await staged()),
    ];
  }
  const { update, progress } = open;
  const attempts = services.listReleaseAttempts(infraDir, update.updateId);
  const newest = attempts.at(-1);
  const lines = [
    `Update ${update.updateId}: ${update.from.releaseId} to ${update.to.releaseId}`,
    `Outcome: ${open.reason === "no-outcome" ? "none recorded" : open.reason}${progress?.phase ? `, phase ${progress.phase}` : ""}`,
  ];
  if (newest) lines.push(`Newest attempt: ${newest.mode}, launched by ${newest.launchedBy}`);
  const host = await hostAttemptLines(infraDir, update, deps);
  lines.push(...host.lines);
  if (progress?.failedService)
    lines.push(
      `Failed service: ${progress.failedService}${progress.message ? `: ${progress.message}` : ""}`,
    );
  else if (progress?.message) lines.push(`Message: ${progress.message}`);
  if (services.releaseHelperRunning(infraDir, update.updateId, await deps.runningHelperAttempts()))
    lines.push("A release helper of this update runs.");
  if (update.backupId === null) lines.push("Backup: none; this update cannot be reverted.");
  else {
    try {
      assertValidBackupName(update.backupId);
      const manifest = readBackupManifest(
        join(resolveBackupDir(dirname(dirname(infraDir)), update.backupId), "manifest.json"),
      );
      lines.push(`Backup: ${update.backupId}, created ${manifest.createdAt}`);
    } catch {
      lines.push(`Backup: ${update.backupId}, which cannot be read`);
    }
  }
  const own = new Set(attempts.map((attempt) => attempt.leaseId));
  const others = openLeaseStore({ directory: leaseStoreDirectory(infraDir), purpose: "host-cli" })
    .list()
    .filter((lease) => !own.has(lease.leaseId));
  if (others.length) {
    lines.push("Held by other operations (finish and revert wait or refuse while they are):");
    for (const lease of others) lines.push(`  ${describeLease(lease)}`);
  }
  lines.push(...(await staged()));
  let hostOnly: boolean;
  try {
    hostOnly = hostOnlyUpdate(infraDir, update);
  } catch {
    hostOnly = false;
  }
  lines.push(
    (await deps.agentContainerExists())
      ? "The operations agent container exists."
      : hostOnly
        ? "No operations agent container exists; nothing of this update waits for it."
        : "No operations agent container exists; update finish and update revert start it from the current configuration.",
  );
  if (host.deferRecovery) return lines;
  const exits = openUpdateExits(infraDir, open);
  if (exits.revertRequired)
    lines.push(
      "A revert of this update was interrupted; only openmapx update revert continues it.",
    );
  if (exits.finish) lines.push("Finish the update: openmapx update finish");
  if (exits.revert) lines.push(`Return to ${update.from.releaseId}: openmapx update revert`);
  return lines;
}
