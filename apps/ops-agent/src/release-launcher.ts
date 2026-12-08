/**
 * The agent's launcher side of the release-helper interface (version 1): it
 * checks the candidate's helper image, writes the update and attempt records,
 * records the attempt's lease children, launches the helper and observes it.
 * Every later candidate's helper is launched this way, so none of it changes
 * without a new interface version.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type ConfigurationReleaseSnapshot,
  type ControlChildReservation,
  controlDigest,
  type LocalLeaseBackend,
  negotiateHelperInterface,
  parseHelperInterfaceVersions,
  type ReleaseHelperLaunchFacts,
  type ReleaseRootKind,
  releaseHelperContainerName,
  releaseHelperDeadlines,
  releaseHelperRunArgs,
  releaseLeaseSettlement,
  releaseLeaseTree,
  releaseStepKey,
} from "@openmapx/core/build-artifacts";
import {
  canonicalJson,
  type ExecutionRef,
  executionRefSchema,
  RELEASE_HELPER_CONTAINER_LABEL,
  RELEASE_HELPER_IMAGE_LABEL,
  RELEASE_HELPER_STOP_GRACE_MS,
  type ReleaseAttemptRecord,
  type ReleaseOutcome,
  type ReleaseProgress,
  type ReleaseUpdateRecord,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import type { MaintenanceFile, ReleaseMaintenanceAdapters } from "./maintenance";
import type { DockerCommandContext, DockerCommandRunner } from "./release-images";

const COMMAND_TIMEOUT_MS = 60_000;
const DRAIN_POLL_MS = 100;

export interface ReleaseLauncherDeps {
  infraDir: string;
  rootDir: string;
  runDocker: DockerCommandRunner;
  /** The agent's own lease store: `localLeases(installationState(installation).leases)`. */
  leases: LocalLeaseBackend;
  /** The running agent's user, groups, Docker socket and mounts, read from its own container. */
  launchFacts(signal: AbortSignal): Promise<ReleaseHelperLaunchFacts>;
  /** Operations other than the maintenance's own that replacing the agent would end. */
  otherActiveOperations(): number;
  now(): number;
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
}

/** The root lease a helper runs under, with the step child it is recorded beneath. */
export interface ReleaseRoot {
  leaseId: string;
  owner: ExecutionRef;
  ownerKind: ReleaseRootKind;
  targets: readonly string[];
  /** A maintenance's reserved `release-handoff` step; null for a finish or revert root. */
  step: { execution: ExecutionRef } | null;
}

/** What the first attempt of an update writes into `update.json`, besides its identity. */
export type ReleaseUpdateDraft = Pick<
  ReleaseUpdateRecord,
  "apiJobId" | "maintenanceId" | "from" | "to" | "backupId"
>;

export interface LaunchedReleaseAttempt {
  updateId: string;
  attemptId: string;
  attemptNumber: number;
  containerId: string | null;
}

/**
 * The attempt's records are written but its helper does not run: `docker run`
 * failed, the launch was cancelled, or its lease child could not be recorded.
 * The caller writes the attempt's outcome; nothing else of this attempt
 * happened.
 */
export class ReleaseAttemptNotStarted extends Error {
  constructor(
    readonly attempt: Omit<LaunchedReleaseAttempt, "containerId">,
    cause: unknown,
  ) {
    super("The release helper was not started", { cause });
    this.name = "ReleaseAttemptNotStarted";
  }
}

const sleepFor = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

function command(signal: AbortSignal): DockerCommandContext {
  return {
    signal: AbortSignal.any([signal, AbortSignal.timeout(COMMAND_TIMEOUT_MS)]),
    emitLog: () => {},
  };
}

/**
 * The interface version the candidate's helper image and this agent share.
 * Refuses with `helper_interface` (`release_refused`) when they share none,
 * or when an existing update's version is not among them.
 */
async function helperInterfaceVersion(
  deps: ReleaseLauncherDeps,
  to: ReleaseUpdateRecord["to"],
  required: number | undefined,
  signal: AbortSignal,
): Promise<number> {
  const label = (
    await deps.runDocker(
      [
        "image",
        "inspect",
        "--format",
        `{{index .Config.Labels "${RELEASE_HELPER_IMAGE_LABEL}"}}`,
        to.helperImageId,
      ],
      command(signal),
    )
  ).trim();
  const offered = parseHelperInterfaceVersions(label);
  // A later attempt speaks the version its update was written with.
  const version =
    required === undefined
      ? negotiateHelperInterface(offered)
      : offered.includes(required) && negotiateHelperInterface([required]) !== null
        ? required
        : null;
  if (version !== null) return version;
  const candidate = services.parseReleaseManifest(to.manifest, to.imagePrefix);
  let applied: ReturnType<typeof services.readAppliedRelease> = null;
  try {
    applied = services.readAppliedRelease(deps.infraDir);
  } catch {
    applied = null;
  }
  throw new services.ReleaseRefusedError(
    applied
      ? services.helperInterfaceRefusal(applied.manifest, candidate)
      : {
          code: "helper_interface",
          message: `${services.releaseLabel(candidate)} cannot be applied by the running release's updater.`,
        },
  );
}

/**
 * Launches one helper attempt: checks the candidate's image label, writes
 * `update.json` once (for the first attempt of an update) and the attempt
 * file, records the step child and, beneath it, the attempt's helper child,
 * waits until no other operation runs, and starts the helper. Nothing is
 * written when the image speaks no shared interface version or the attempt
 * would have less time than a helper needs; once the attempt file exists, any
 * failure to start the helper is {@link ReleaseAttemptNotStarted}.
 */
export async function launchReleaseAttempt(
  deps: ReleaseLauncherDeps,
  input: {
    update: ReleaseUpdateRecord | null;
    create?: ReleaseUpdateDraft;
    mode: "apply" | "resolve" | "finish" | "revert";
    root: ReleaseRoot;
    cancelled(): boolean;
    signal: AbortSignal;
  },
): Promise<LaunchedReleaseAttempt> {
  const { root, signal } = input;
  signal.throwIfAborted();
  if (!input.update && !input.create) throw Error("A new update needs its record");
  const to = input.update?.to ?? (input.create as ReleaseUpdateDraft).to;
  const version = (await helperInterfaceVersion(
    deps,
    to,
    input.update?.version,
    signal,
  )) as ReleaseAttemptRecord["version"];
  const facts = await deps.launchFacts(signal);
  const now = deps.now();
  const deadlines = releaseHelperDeadlines(now, root.owner.deadlineAt);
  if (!deadlines) throw Error("No release helper attempt fits before the root's deadline");
  const updateId = input.update?.updateId ?? randomUUID();
  const attemptId = randomUUID();
  const attemptNumber = input.update ? services.nextAttemptNumber(deps.infraDir, updateId) : 1;
  const tree = releaseLeaseTree({
    root: { owner: root.owner, ownerKind: root.ownerKind, targets: root.targets },
    step: root.step,
    attempt: { updateId, attemptId, mode: input.mode, number: attemptNumber },
    childDeadlineAt: deadlines.childDeadlineAt,
  });
  const directory = services.releaseUpdateDirectory(deps.infraDir, updateId);
  if (!input.update) {
    services.writeReleaseRecordAtomically(join(directory, "update.json"), {
      ...input.create,
      version,
      updateId,
      createdAt: new Date(now).toISOString(),
    });
    // Update directories stay bounded: the newest and every open one are kept.
    try {
      services.pruneReleaseUpdates(deps.infraDir);
    } catch (error) {
      console.warn("Release update records could not be pruned", error);
    }
  }
  const attemptFile = join(directory, `attempt-${attemptNumber}.json`);
  services.writeReleaseRecordAtomically(attemptFile, {
    version,
    updateId,
    attemptId,
    mode: input.mode,
    leaseId: root.leaseId,
    leaseChild: tree.helper.key,
    deadlineAt: new Date(deadlines.childDeadlineAt).toISOString(),
    launchedBy: "ops-agent",
    launcherContainerId: null,
  } satisfies ReleaseAttemptRecord);
  const attempt = { updateId, attemptId, attemptNumber };
  try {
    // Both children are recorded before the container exists.
    await deps.leases.delegate({ leaseId: root.leaseId, child: tree.step });
    await deps.leases.delegate({ leaseId: root.leaseId, child: tree.helper });
    // Admissions are closed meanwhile; what still runs finishes before the
    // helper may replace the agent.
    const sleep = deps.sleep ?? sleepFor;
    while (deps.otherActiveOperations() > 0 && !input.cancelled()) {
      signal.throwIfAborted();
      await sleep(DRAIN_POLL_MS, signal);
    }
    const child = deps.leases
      .readSync(root.leaseId)
      ?.children.find((entry) => entry.key === tree.helper.key);
    if (child?.state !== "held" || input.cancelled() || signal.aborted)
      throw Error("The release helper launch was cancelled");
    const started = await deps.runDocker(
      releaseHelperRunArgs(facts, {
        rootDir: deps.rootDir,
        attemptId,
        attemptFile,
        helperImageId: to.helperImageId,
      }),
      command(signal),
    );
    const containerId = started.trim();
    return { ...attempt, containerId: /^[a-f0-9]{64}$/.test(containerId) ? containerId : null };
  } catch (error) {
    throw new ReleaseAttemptNotStarted(attempt, error);
  }
}

export type ReleaseObservation =
  | { state: "running" }
  | { state: "exited"; progress: ReleaseProgress }
  | { state: "exited-without-outcome" }
  | { state: "overdue" };

/** The helper container of an attempt and its Docker state, or null when it is gone. */
async function findReleaseHelper(
  deps: Pick<ReleaseLauncherDeps, "runDocker">,
  attemptId: string,
): Promise<{ id: string; state: string } | null> {
  const listed = (
    await deps.runDocker(
      [
        "container",
        "ls",
        "--all",
        "--no-trunc",
        "--filter",
        `label=${RELEASE_HELPER_CONTAINER_LABEL}=${attemptId}`,
        "--format",
        "{{.ID}} {{.State}}",
      ],
      command(AbortSignal.timeout(COMMAND_TIMEOUT_MS)),
    )
  )
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (listed.length > 1) throw Error("More than one release helper container for one attempt");
  const [id, state] = listed[0]?.split(" ") ?? [];
  return id ? { id, state: state ?? "" } : null;
}

/**
 * What the attempt's helper did: still running, running past the time it may
 * (one hour after its child's deadline, never past the root's), exited with
 * an outcome of this attempt in `progress.json`, or exited or gone without one.
 */
export async function observeReleaseAttempt(
  deps: Pick<ReleaseLauncherDeps, "infraDir" | "runDocker" | "now">,
  updateId: string,
  attempt: ReleaseAttemptRecord,
  rootDeadlineAt: number = Number.MAX_SAFE_INTEGER,
): Promise<ReleaseObservation> {
  const container = await findReleaseHelper(deps, attempt.attemptId);
  if (container?.state === "running" || container?.state === "restarting") {
    const stopAt = Math.min(
      Date.parse(attempt.deadlineAt) + RELEASE_HELPER_STOP_GRACE_MS,
      rootDeadlineAt,
    );
    return deps.now() >= stopAt ? { state: "overdue" } : { state: "running" };
  }
  let progress: ReleaseProgress | null = null;
  try {
    progress = services.readReleaseProgress(deps.infraDir, updateId);
  } catch {
    // An unreadable progress file names no outcome; the resolve attempt keeps it.
    progress = null;
  }
  return progress?.attemptId === attempt.attemptId && progress.outcome !== null
    ? { state: "exited", progress }
    : { state: "exited-without-outcome" };
}

/**
 * Settles, as known with the release outcome in the receipt, the attempt's
 * helper child when its helper did not, and then, with `step`, the step child
 * above it. Repeating it changes nothing; a lease that is gone has nothing
 * left to settle.
 */
export async function settleReleaseAttemptChildren(
  deps: Pick<ReleaseLauncherDeps, "leases">,
  root: Pick<ReleaseRoot, "leaseId" | "owner">,
  attempt: ReleaseAttemptRecord,
  outcome: ReleaseOutcome,
  options: { step: boolean } = { step: true },
): Promise<void> {
  const lease = deps.leases.readSync(root.leaseId);
  if (!lease) return;
  const settle = async (key: string) => {
    const child = deps.leases.readSync(root.leaseId)?.children.find((entry) => entry.key === key);
    if (!child || child.state === "settled") return;
    await deps.leases.settle({
      leaseId: root.leaseId,
      key,
      settlement: releaseLeaseSettlement(executionRefSchema.parse(child.execution), {
        updateId: attempt.updateId,
        attemptId: attempt.attemptId,
        outcome,
      }),
    });
  };
  if (attempt.leaseChild) await settle(attempt.leaseChild);
  if (options.step) await settle(releaseStepKey(root.owner.operationKey));
}

/** `docker stop -t 60` of the attempt's helper. */
export async function stopReleaseHelper(
  deps: Pick<ReleaseLauncherDeps, "runDocker">,
  attemptId: string,
): Promise<void> {
  await deps.runDocker(
    ["stop", "-t", "60", releaseHelperContainerName(attemptId)],
    command(AbortSignal.timeout(COMMAND_TIMEOUT_MS + 60_000)),
  );
}

/** Removes the attempt's exited helper container once its outcome is recorded. */
export async function removeReleaseHelper(
  deps: Pick<ReleaseLauncherDeps, "runDocker">,
  attemptId: string,
): Promise<void> {
  if (!(await findReleaseHelper(deps, attemptId))) return;
  await deps.runDocker(
    ["rm", releaseHelperContainerName(attemptId)],
    command(AbortSignal.timeout(COMMAND_TIMEOUT_MS)),
  );
}

/** The execution of a reserved child recorded in the lease store directly. */
export function reservedChildExecution(
  reservation: ControlChildReservation,
  deadlineAt: number,
): ExecutionRef {
  return {
    ...reservation.execution,
    operationFingerprint: reservation.operationFingerprint,
    deadlineAt,
    fingerprint: controlDigest({
      kind: reservation.kind,
      operationFingerprint: reservation.operationFingerprint,
      deadlineAt,
    }),
  };
}

/** A release maintenance's root: its lease on every registered service and
 * the reserved `release-handoff` step, both until the maintenance's deadline. */
export function maintenanceReleaseRoot(file: MaintenanceFile): ReleaseRoot {
  const reservation = file.plan.reservations.find((value) => value.phase === "release-handoff");
  if (!reservation) throw Error("The maintenance reserved no release-handoff step");
  return {
    leaseId: file.record.leaseId,
    owner: file.plan.prepare,
    ownerKind: "configurationMaintenance.prepare",
    targets: reservation.serviceIds,
    step: { execution: reservedChildExecution(reservation, file.plan.prepare.deadlineAt) },
  };
}

/** The configuration generations as the launcher reads them. */
export interface ReleaseGenerationState {
  currentRevisionId(): string | null;
  /** The release the current generation pins, with that generation's revision. */
  runningRelease(): Pick<
    ReleaseUpdateRecord["from"],
    "releaseId" | "manifestDigest" | "ociDigest" | "revisionId"
  > | null;
  /** A retained generation's data link plan; null when it cannot be read. */
  hardlinkPlan(revisionId: string): unknown;
}

/** {@link ReleaseGenerationState} over the instance's generations. */
export function hostGenerationState(infraDir: string): ReleaseGenerationState {
  return {
    currentRevisionId: () => services.currentConfigurationGeneration(infraDir),
    runningRelease() {
      const revisionId = services.currentConfigurationGeneration(infraDir);
      const applied = services.readAppliedRelease(infraDir);
      if (!revisionId || !applied) return null;
      return {
        releaseId: applied.manifest.release,
        manifestDigest: `sha256:${applied.manifestDigest}`,
        ociDigest: applied.ociDigest ? `sha256:${applied.ociDigest}` : null,
        revisionId,
      };
    },
    hardlinkPlan(revisionId) {
      try {
        const directory = dirname(
          services.configurationGenerationComposeFile(infraDir, revisionId),
        );
        return JSON.parse(
          readFileSync(join(directory, services.GENERATED_HARDLINK_PLAN_FILE), "utf8"),
        ) as unknown;
      } catch {
        return null;
      }
    },
  };
}

export interface ReleaseMaintenanceDeps extends ReleaseLauncherDeps, ReleaseGenerationState {
  /** The candidate's operations-agent image id, observed on the host against its pin. */
  helperImageId(release: ConfigurationReleaseSnapshot, signal: AbortSignal): Promise<string>;
  /** A backup's labels; null when it does not exist. */
  readBackupLabels(backupId: string): Record<string, string> | null;
  /** Applies the current generation's data links under the maintenance's lease. */
  applyLinks(input: {
    file: MaintenanceFile;
    revisionId: string;
    signal: AbortSignal;
  }): Promise<void>;
}

/** What `update.json` records of the running release, the candidate and the pre-update backup. */
async function releaseUpdateDraft(
  deps: ReleaseMaintenanceDeps,
  file: MaintenanceFile,
  signal: AbortSignal,
): Promise<ReleaseUpdateDraft> {
  const release = file.plan.release;
  if (!release) throw Error("The maintenance applies no release");
  const running = deps.runningRelease();
  const agent = file.originalContainers.find((value) => value.serviceId === "ops-agent");
  if (!running || running.revisionId !== file.plan.operation.expectedCurrentRevisionId)
    throw Error("The running release's generation is not the one the maintenance prepared");
  if (!agent) throw Error("The running operations agent was not found");
  let ociDigest: string | null = null;
  try {
    ociDigest = services.readCachedReleaseOciDigest(deps.infraDir, release.manifestDigest);
  } catch {
    ociDigest = null;
  }
  const backupId = `pre-update-${file.record.apiJobId}`;
  const labels = deps.readBackupLabels(backupId);
  return {
    apiJobId: file.record.apiJobId,
    maintenanceId: file.record.maintenanceId,
    from: {
      releaseId: running.releaseId,
      manifestDigest: running.manifestDigest,
      ociDigest: running.ociDigest,
      revisionId: running.revisionId,
      agentImageId: agent.provenance.imageId,
    },
    to: {
      releaseId: release.releaseId,
      manifestDigest: `sha256:${release.manifestDigest}`,
      ociDigest,
      imagePrefix: release.imagePrefix,
      manifest: release.canonicalManifest,
      helperImageId: await deps.helperImageId(release, signal),
    },
    // The update names the backup the API took for it, and only that one.
    backupId:
      labels?.[services.BACKUP_RESERVED_LABELS.job] === file.record.apiJobId ? backupId : null,
  };
}

const maintenanceIdOf = (file: MaintenanceFile) => file.record.maintenanceId;

/** The launcher side of a release maintenance over the host. */
export function createReleaseMaintenanceAdapters(
  deps: ReleaseMaintenanceDeps,
): ReleaseMaintenanceAdapters {
  const rootDeadline = (file: MaintenanceFile) => file.plan.prepare.deadlineAt;
  return {
    async launch(file, input) {
      const root = maintenanceReleaseRoot(file);
      if (input.mode === "resolve") {
        const updateId = file.record.release?.updateId;
        if (!updateId) throw Error("The maintenance names no update to resolve");
        return launchReleaseAttempt(deps, {
          update: services.readReleaseUpdate(deps.infraDir, updateId),
          mode: "resolve",
          root,
          cancelled: input.cancelled,
          signal: input.signal,
        });
      }
      const existing = this.findUpdate(file);
      return launchReleaseAttempt(deps, {
        update: existing === null ? null : services.readReleaseUpdate(deps.infraDir, existing),
        ...(existing === null
          ? { create: await releaseUpdateDraft(deps, file, input.signal) }
          : {}),
        mode: "apply",
        root,
        cancelled: input.cancelled,
        signal: input.signal,
      });
    },
    findUpdate(file) {
      return (
        services
          .listReleaseUpdates(deps.infraDir)
          .find((update) => update.maintenanceId === file.record.maintenanceId)?.updateId ?? null
      );
    },
    attempts: (updateId) => services.listReleaseAttempts(deps.infraDir, updateId),
    observe: (file, updateId, attempt) =>
      observeReleaseAttempt(deps, updateId, attempt, rootDeadline(file)),
    stop: (attemptId) => stopReleaseHelper(deps, attemptId),
    remove: (attemptId) => removeReleaseHelper(deps, attemptId),
    settleChildren: (file, attempt, outcome, options) =>
      settleReleaseAttemptChildren(deps, maintenanceReleaseRoot(file), attempt, outcome, options),
    writeLauncherOutcome: (input) => services.writeLauncherOutcome(deps.infraDir, input),
    readProgress: (updateId) => services.readReleaseProgress(deps.infraDir, updateId),
    currentRevisionId: () => deps.currentRevisionId(),
    async applyHardlinks(file, revisionId, signal) {
      const updateId = file.record.release?.updateId;
      if (!updateId) throw Error("The maintenance names no update");
      const previous = services.readReleaseUpdate(deps.infraDir, updateId).from.revisionId;
      const current = deps.hardlinkPlan(revisionId);
      if (current === null) {
        console.warn("The committed generation's data links cannot be read", maintenanceIdOf(file));
        return "failed";
      }
      // Only links that changed are applied; the previous generation's are in place.
      if (canonicalJson(current) === canonicalJson(deps.hardlinkPlan(previous))) return "unchanged";
      try {
        await deps.applyLinks({ file, revisionId, signal });
        return "applied";
      } catch (error) {
        console.warn("The committed generation's data links could not be applied", error);
        return "failed";
      }
    },
  };
}
