/**
 * `openmapx update status`, `update finish` and `update revert`: the host's
 * way on from an open update, without the API. Finish and revert run the
 * candidate's release helper in this process, under a host lease on every
 * registered service, with an attempt file that names this launcher
 * container, so a later command can tell that a killed attempt is gone.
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
import { ownContainerId, takeOverDeadHostAttempt } from "./host-attempt-takeover";
import {
  currentHostLease,
  leasedHostEffect,
  registeredServiceIds,
  withHostTargets,
} from "./host-effect";
import { ensureComposeImages, ensureReferencedImages, imagePullRunner } from "./image-acquisition";
import {
  type LauncherContext,
  launcherContext,
  reexecInRelease,
  runningRelease,
} from "./launcher-reexec";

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
export interface HostReleaseAttemptDeps {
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
  serviceIds(): Promise<string[]>;
  generationImages(infraDir: string, revisionId: string): Promise<string[]>;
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
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  now(): number;
  print(line: string): void;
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
  const progress = services.readReleaseProgress(infraDir, updateId);
  return attempt !== null && progress?.attemptId === attempt.attemptId ? progress.outcome : null;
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

/** Makes every image of `revisionId` present before the first effect; a generation not retained pulls nothing. */
async function pullTargetImages(
  infraDir: string,
  revisionId: string,
  signal: AbortSignal,
  deps: HostReleaseAttemptDeps,
): Promise<string[]> {
  let images: string[];
  try {
    images = await deps.generationImages(infraDir, revisionId);
  } catch {
    // The helper refuses a generation that is not retained with its own reason.
    return [];
  }
  const missing: string[] = [];
  for (const reference of images)
    if (!(await deps.imagePresent(reference))) missing.push(reference);
  for (const reference of missing) {
    signal.throwIfAborted();
    deps.print(`Pulling ${reference}`);
    try {
      await deps.pullImage(reference, signal, infraDir);
    } catch (error) {
      throw new Error(
        `The image ${reference} could not be pulled, so the update was left as it is: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const absent: string[] = [];
  for (const reference of missing)
    if (!(await deps.imagePresent(reference))) absent.push(reference);
  return absent;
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
  deps: HostReleaseAttemptDeps,
): Promise<void> {
  const restored = services.earlierRevertStep(infraDir, update.updateId, progress) >= 4;
  const missingImages = await pullTargetImages(
    infraDir,
    update.from.revisionId,
    input.signal,
    deps,
  );
  const refusal = deps.revertRefusal({
    infraDir,
    update,
    missingImages,
    storage: await deps.storage(infraDir),
    now: new Date(deps.now()),
    restored,
  });
  if (refusal !== null)
    throw new Error(`The revert was refused (${refusal.code}): ${refusal.message}`);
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
  if (services.listReleaseUpdates(infraDir)[0]?.updateId !== updateId)
    throw new Error(`Update ${updateId} is not the newest update`);
  // A stopped agent settles nothing: start it, as a missing one is created,
  // so it releases the maintenance this attempt would otherwise wait for.
  if (!(await deps.agentContainerRunning())) {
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
    if (dead) await takeOverDeadAttempt(infraDir, updateId, dead, recorded, deps);
    const outcome = recorded ?? "unknown";
    deps.print(`Update ${updateId} is no longer open; it ended ${outcome}.`);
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
  if (dead) await takeOverDeadAttempt(infraDir, updateId, dead, recorded, deps);
  if (mode === "revert") await prepareRevert(infraDir, update, progress, input, deps);
  else {
    // The raw progress, as the finish reads it: the newest attempt may have
    // written none, while an earlier one recorded the committed generation.
    const committed = services.readReleaseProgress(infraDir, updateId)?.committedRevisionId;
    if (committed) {
      const absent = await pullTargetImages(infraDir, committed, signal, deps);
      if (absent.length)
        throw new Error(`These images are not on the host after their pull: ${absent.join(", ")}`);
    }
  }
  const attemptId = randomUUID();
  const targets = await deps.serviceIds();
  const outcome = await withHostTargets<ReleaseOutcome>(
    {
      kind: `release.${mode}`,
      targets,
      budgetMs: RELEASE_HELPER_BUDGET_MS,
      settlementOf: (owner, result) =>
        releaseLeaseSettlement(owner, { updateId, attemptId, outcome: result ?? "unknown" }),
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
      return deps.runMode(attempt.mode, { rootDir, attempt, update, signal });
    },
  );
  // A maintenance that ended partial or unknown before its data links leaves
  // them owed on its record; converge applies them, this process does not.
  if (mode === "finish" && outcome === "committed" && linksOwed(infraDir, update, deps))
    deps.print(
      "The update's data links are still owed; this command does not apply them. Once the API runs, run converge (openmapx system converge, or Converge in Admin → System), as the attention item there says.",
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

/** Settles and releases a killed host attempt's lease with the outcome it recorded. */
async function takeOverDeadAttempt(
  infraDir: string,
  updateId: string,
  dead: ReleaseAttemptRecord,
  recorded: ReleaseOutcome | null,
  deps: HostReleaseAttemptDeps,
): Promise<void> {
  const taken = await takeOverDeadHostAttempt({
    infraDir,
    leaseId: dead.leaseId,
    launcherContainerId: dead.launcherContainerId,
    ...(deps.containerRunning ? { containerRunning: deps.containerRunning } : {}),
    settlement: (owner) =>
      releaseLeaseSettlement(owner, {
        updateId,
        attemptId: dead.attemptId,
        outcome: recorded ?? "unknown",
      }),
  });
  if (taken.tookOver)
    deps.print(`Took over the lease of the interrupted attempt ${taken.operationKey}`);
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
      deps.print("No update is open.");
      return 1;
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

/**
 * What `update status` prints: the update's releases, its outcome and phase,
 * the failed service with the helper's message, the backup a revert returns
 * to, every lease of another operation that would make finish or revert
 * wait or refuse, whether an agent container exists, and the two commands.
 */
export async function describeOpenUpdate(
  infraDir: string,
  partial: Partial<
    Pick<HostReleaseAttemptDeps, "runningHelperAttempts" | "agentContainerExists">
  > = {},
): Promise<string[]> {
  const deps = withDefaults(partial);
  const open = services.openReleaseUpdate(infraDir);
  if (!open) {
    const last = services.readLastReleaseUpdate(infraDir);
    return last
      ? [
          "No update is open.",
          `The last update ${last.updateId}, ${last.fromRelease} to ${last.toRelease}, ended ${last.outcome ?? "without a recorded outcome"}.`,
        ]
      : ["No update is open."];
  }
  const { update, progress } = open;
  const attempts = services.listReleaseAttempts(infraDir, update.updateId);
  const newest = attempts.at(-1);
  const lines = [
    `Update ${update.updateId}: ${update.from.releaseId} to ${update.to.releaseId}`,
    `Outcome: ${open.reason === "no-outcome" ? "none recorded" : open.reason}${progress?.phase ? `, phase ${progress.phase}` : ""}`,
  ];
  if (newest) lines.push(`Newest attempt: ${newest.mode}, launched by ${newest.launchedBy}`);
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
  lines.push(
    (await deps.agentContainerExists())
      ? "The operations agent container exists."
      : "No operations agent container exists; update finish and update revert start it from the current configuration.",
  );
  lines.push("Finish the update: openmapx update finish");
  if (update.backupId !== null)
    lines.push(`Return to ${update.from.releaseId}: openmapx update revert`);
  return lines;
}
