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
  leaseStoreDirectory,
  negotiateHelperInterface,
  openLeaseStore,
  parseHelperInterfaceVersions,
  type ReleaseHelperLaunchFacts,
  type ReleaseRootKind,
  releaseHelperContainerName,
  releaseHelperDeadlines,
  releaseHelperRunArgs,
  releaseLeaseSettlement,
  releaseLeaseTree,
  releaseStepKey,
  type StoredLeaseRecord,
} from "@openmapx/core/build-artifacts";
import {
  canonicalJson,
  type ExecutionRef,
  executionRefSchema,
  type MaintenanceRecord,
  RELEASE_HELPER_CONTAINER_LABEL,
  RELEASE_HELPER_IMAGE_LABEL,
  RELEASE_HELPER_STOP_GRACE_MS,
  RELEASE_ROOT_KINDS,
  type ReleaseAttemptRecord,
  type ReleaseMaintenance,
  type ReleaseOutcome,
  type ReleaseProgress,
  type ReleaseRootHoldReason,
  type ReleaseUpdateRecord,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import type { MaintenanceFile, ReleaseMaintenanceAdapters } from "./maintenance";
import type { DockerCommandContext, DockerCommandRunner } from "./release-images";
import type { ReleaseRootNote, ReleaseRootNotes } from "./release-root-notes";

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

/** The data links were not applied for a passing reason (the agent stops, or
 * data-manager is busy); nothing about them is final. */
export class ReleaseLinksDeferred extends Error {
  constructor(cause: unknown) {
    super("The committed generation's data links were not applied yet", { cause });
    this.name = "ReleaseLinksDeferred";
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
    /** Runs once the launch is checked, immediately before its first record is written. */
    beforeRecords?(): Promise<void>;
  },
): Promise<LaunchedReleaseAttempt> {
  const { root, signal } = input;
  signal.throwIfAborted();
  if (!input.update && !input.create) throw Error("A new update needs its record");
  const to = input.update?.to ?? (input.create as ReleaseUpdateDraft).to;
  const updateId = input.update?.updateId ?? randomUUID();
  const attemptId = randomUUID();
  const attemptNumber = input.update ? services.nextAttemptNumber(deps.infraDir, updateId) : 1;
  let version: ReleaseAttemptRecord["version"];
  let facts: ReleaseHelperLaunchFacts;
  let deadlines: NonNullable<ReturnType<typeof releaseHelperDeadlines>>;
  let now: number;
  try {
    version = (await helperInterfaceVersion(
      deps,
      to,
      input.update?.version,
      signal,
    )) as ReleaseAttemptRecord["version"];
    facts = await deps.launchFacts(signal);
    now = deps.now();
    const fits = releaseHelperDeadlines(now, root.owner.deadlineAt);
    if (!fits) throw Error("No release helper attempt fits before the root's deadline");
    deadlines = fits;
  } catch (error) {
    // An update written without its first attempt ends once no attempt can
    // ever start: that attempt is written without a helper.
    if (input.update && attemptNumber === 1 && launchNeverStarts(deps, root, error))
      throw new ReleaseAttemptNotStarted(
        unstartedFirstAttempt(deps, input.update, attemptId, input.mode, root),
        error,
      );
    throw error;
  }
  const tree = releaseLeaseTree({
    root: { owner: root.owner, ownerKind: root.ownerKind, targets: root.targets },
    step: root.step,
    attempt: { updateId, attemptId, mode: input.mode, number: attemptNumber },
    childDeadlineAt: deadlines.childDeadlineAt,
  });
  const directory = services.releaseUpdateDirectory(deps.infraDir, updateId);
  await input.beforeRecords?.();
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
  writeAttempt(deps, attemptFile, attemptNumber, {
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
  let runIssued = false;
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
    runIssued = true;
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
    if (!runIssued) throw new ReleaseAttemptNotStarted(attempt, error);
    // A `docker run` that failed or timed out may still have created or
    // started the helper: only an attempt without a container never started.
    let container: Awaited<ReturnType<typeof findReleaseHelper>>;
    try {
      container = await findReleaseHelper(deps, attemptId);
    } catch (lookup) {
      console.warn("The release helper's container could not be looked up", lookup);
      // Whether it started is not known: it is observed as launched.
      return { ...attempt, containerId: null };
    }
    if (container)
      return { ...attempt, containerId: /^[a-f0-9]{64}$/.test(container.id) ? container.id : null };
    throw new ReleaseAttemptNotStarted(attempt, error);
  }
}

/** Whether no attempt of this launch can ever start: the candidate's helper is
 * refused, or no attempt fits before the root's deadline any more. */
function launchNeverStarts(
  deps: Pick<ReleaseLauncherDeps, "now">,
  root: ReleaseRoot,
  error: unknown,
): boolean {
  return (
    error instanceof services.ReleaseRefusedError ||
    releaseHelperDeadlines(deps.now(), root.owner.deadlineAt) === null
  );
}

/** No helper can run until its attempt is visible. A restart with only
 * update.json (or its initial checkpoint) can safely retry that first launch. */
function writeAttempt(
  deps: Pick<ReleaseLauncherDeps, "infraDir" | "now">,
  path: string,
  number: number,
  attempt: ReleaseAttemptRecord,
): void {
  if (number === 1 && attempt.mode === "apply") {
    const { version, updateId, attemptId } = attempt;
    // Refuse unreadable evidence even when no attempt has been published.
    const previous = services.readReleaseProgress(deps.infraDir, updateId);
    if (
      previous &&
      (previous.phase !== "verifying" ||
        previous.outcome !== null ||
        previous.committedRevisionId ||
        previous.fingerprintBefore ||
        previous.failedService ||
        previous.services.length)
    )
      throw Error(
        "Unexpected progress before the first attempt. Check openmapx update status and restore the update records.",
      );
    services.writeReleaseRecordAtomically(join(dirname(path), "progress.json"), {
      version,
      updateId,
      attemptId,
      phase: "verifying",
      outcome: null,
      fingerprintBefore: null,
      committedRevisionId: null,
      failedService: null,
      message: null,
      services: [],
      updatedAt: new Date(deps.now()).toISOString(),
    } satisfies ReleaseProgress);
  }
  services.writeReleaseRecordAtomically(path, attempt);
}

/** Writes the first attempt of an update whose helper can never start, with no
 * lease child, so the launcher records its outcome and the update closes. */
function unstartedFirstAttempt(
  deps: Pick<ReleaseLauncherDeps, "infraDir" | "now">,
  update: ReleaseUpdateRecord,
  attemptId: string,
  mode: ReleaseAttemptRecord["mode"],
  root: ReleaseRoot,
): Omit<LaunchedReleaseAttempt, "containerId"> {
  writeAttempt(
    deps,
    join(services.releaseUpdateDirectory(deps.infraDir, update.updateId), "attempt-1.json"),
    1,
    {
      version: update.version,
      updateId: update.updateId,
      attemptId,
      mode,
      leaseId: root.leaseId,
      leaseChild: null,
      deadlineAt: new Date(root.owner.deadlineAt).toISOString(),
      launchedBy: "ops-agent",
      launcherContainerId: null,
    } satisfies ReleaseAttemptRecord,
  );
  return { updateId: update.updateId, attemptId, attemptNumber: 1 };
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
  if (container && services.releaseHelperContainerRunning(container.state)) {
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
  if (progress?.attemptId !== attempt.attemptId || progress.outcome === null)
    return { state: "exited-without-outcome" };
  // The writer may have exited between progress.json and the public status file.
  const { update } = services.assertCurrentReleaseAttempt(
    deps.infraDir,
    updateId,
    attempt.attemptId,
  );
  services.writeUpdateStatus(deps.infraDir, update, progress.outcome, progress.updatedAt);
  return { state: "exited", progress };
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
async function stopReleaseHelper(
  deps: Pick<ReleaseLauncherDeps, "runDocker">,
  attemptId: string,
): Promise<void> {
  await deps.runDocker(
    ["stop", "-t", "60", releaseHelperContainerName(attemptId)],
    command(AbortSignal.timeout(COMMAND_TIMEOUT_MS + 60_000)),
  );
}

/** Removes the attempt's exited helper container once its outcome is recorded;
 * nothing when it is gone or still counts as running. */
async function removeReleaseHelper(
  deps: Pick<ReleaseLauncherDeps, "runDocker">,
  attemptId: string,
): Promise<void> {
  const container = await findReleaseHelper(deps, attemptId);
  if (!container || services.releaseHelperContainerRunning(container.state)) return;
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
    findUpdate: (file) =>
      services.releaseUpdateOfMaintenance(deps.infraDir, file.record.maintenanceId),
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
        // Stopped, or data-manager is busy: the links are applied again later.
        if (signal.aborted || (error as { errorClass?: unknown }).errorClass === "busy")
          throw new ReleaseLinksDeferred(error);
        console.warn("The committed generation's data links could not be applied", error);
        return "failed";
      }
    },
  };
}

type LinksResult = "unchanged" | "applied" | "failed";

/** What a finish or revert root's own execution recorded about itself. */
interface AgentRootEffect {
  /** The update the root's operation names. */
  updateId: string;
  /** Its own settlement: none yet, an unknown outcome, or a known one. */
  settlement: "none" | "unknown" | "known";
  /** Whether it recorded the start of its effect. */
  effectStarted: boolean;
}

/** The settlement the files prove for a root whose operation ended without a known one. */
type AgentRootReceipt =
  /** An attempt under the root was written: the operation launched it. */
  | { kind: "ops-result"; result: { attemptId: string } }
  /** The operation ended before its effect began. */
  | { kind: "not-started" }
  /** Its effect began, and no attempt under it was ever written. */
  | { kind: "release-attempt-not-written"; updateId: string; leaseId: string };

/** What the agent's observer of finish and revert attempts needs besides the launcher. */
export interface AgentReleaseObserverDeps
  extends ReleaseLauncherDeps,
    Pick<ReleaseGenerationState, "hardlinkPlan"> {
  /** The root leases of release maintenances: the attempts under them are theirs to observe. */
  maintenanceLeaseIds(): ReadonlySet<string>;
  /** The attempt ids that release helper containers counting as running name in their label. */
  runningHelperAttempts(signal: AbortSignal): Promise<string[]>;
  /** Whether the operation with this key is still queued or running in this agent. */
  rootOperationActive(operationKey: string): boolean;
  /** What a root's own execution recorded; throws when it cannot be read. */
  rootEffect(owner: ExecutionRef): Promise<AgentRootEffect>;
  /** Records a root's own settlement as the files prove it. */
  settleRoot(owner: ExecutionRef, receipt: AgentRootReceipt): Promise<void>;
  /** Settles a finish or revert root from its operation's receipt and releases it. */
  releaseRoot(lease: StoredLeaseRecord): Promise<void>;
  /** The update's maintenance record as the owed data links need it. */
  maintenanceRelease(
    maintenanceId: string,
  ):
    | { state: MaintenanceRecord["state"]; release: ReleaseMaintenance | null }
    | "missing"
    | "unreadable";
  /** Applies a generation's data links under a finish root. */
  applyRootLinks(input: {
    owner: ExecutionRef;
    revisionId: string;
    signal: AbortSignal;
  }): Promise<void>;
  /** Records on the update's maintenance the data links a finish applied. */
  recordFinishLinks(maintenanceId: string, result: LinksResult): Promise<void>;
  /** Why a root is held and its owed links' failures, kept beside the maintenance records. */
  rootNotes: ReleaseRootNotes;
  /** The roots whose owed links this agent process has tried; empty in a process that just started. */
  linkRootsTried: Set<string>;
}

const AGENT_ROOT_KINDS: ReadonlySet<string> = new Set(["release.finish", "release.revert"]);

/** How long after their first failure a finish's owed data links are tried
 * again while data-manager is busy or still starting; never past the root's deadline. */
export const OWED_LINKS_RETRY_WINDOW_MS = 15 * 60_000;
const OWED_LINKS_FIRST_DELAY_MS = 5_000;
const OWED_LINKS_MAX_DELAY_MS = 2 * 60_000;
/** An agent that just started and finds the last failure older than this was
 * stopped meanwhile: the retry window starts again. */
const OWED_LINKS_RESUME_GAP_MS = 2 * OWED_LINKS_MAX_DELAY_MS;

const owedLinksDelay = (failures: number) =>
  Math.min(OWED_LINKS_FIRST_DELAY_MS * 2 ** (failures - 1), OWED_LINKS_MAX_DELAY_MS);

/** The root's note; one that cannot be read counts as none, and is rewritten. */
function rootNote(deps: AgentReleaseObserverDeps, leaseId: string): ReleaseRootNote | null {
  try {
    return deps.rootNotes.read(leaseId);
  } catch (error) {
    console.warn("A release root's note cannot be read; it is written again", leaseId, error);
    return null;
  }
}

function writeRootNote(deps: AgentReleaseObserverDeps, note: ReleaseRootNote): void {
  try {
    deps.rootNotes.write(note);
  } catch (error) {
    console.warn("A release root's note cannot be written", note.leaseId, error);
  }
}

/** Records why a root stays held, for `release.status`; the first time it was held for this reason stays. */
function holdRoot(
  deps: AgentReleaseObserverDeps,
  leaseId: string,
  updateId: string | null,
  reason: ReleaseRootHoldReason,
): void {
  const note = rootNote(deps, leaseId);
  const known = updateId ?? note?.updateId ?? null;
  if (note?.held?.reason === reason && note.updateId === known) return;
  writeRootNote(deps, {
    version: 1,
    leaseId,
    updateId: known,
    held: { reason, since: new Date(deps.now()).toISOString() },
    links: note?.links ?? null,
  });
}

/** Clears a hold for one of `reasons` once what it waited for can be read again. */
function clearRootHold(
  deps: AgentReleaseObserverDeps,
  leaseId: string,
  reasons: readonly ReleaseRootHoldReason[],
): void {
  const note = rootNote(deps, leaseId);
  if (note?.held && reasons.includes(note.held.reason))
    writeRootNote(deps, { ...note, held: null });
}

/** Releases a root, and drops its note once its lease is gone. */
async function releaseAgentRoot(
  deps: AgentReleaseObserverDeps,
  lease: StoredLeaseRecord,
): Promise<void> {
  await deps.releaseRoot(lease);
  if (!deps.leases.readSync(lease.leaseId))
    try {
      deps.rootNotes.remove(lease.leaseId);
    } catch (error) {
      console.warn("A released release root's note cannot be removed", lease.leaseId, error);
    }
}

/** Drops the notes of roots whose lease is gone. */
function forgetReleasedRoots(deps: AgentReleaseObserverDeps): void {
  try {
    for (const note of deps.rootNotes.list())
      if (!deps.leases.readSync(note.leaseId)) deps.rootNotes.remove(note.leaseId);
  } catch (error) {
    console.warn("Notes of released release roots cannot be removed", error);
  }
}

/** Whether the links were not applied for a passing reason: data-manager is
 * busy, still starting, or not accepting connections yet. */
function linksDeferrable(error: unknown): boolean {
  for (let cause = error, depth = 0; cause && depth < 8; depth += 1) {
    if (
      cause instanceof ReleaseLinksDeferred ||
      (cause as { errorClass?: unknown }).errorClass === "busy" ||
      (cause as { code?: unknown }).code === "ECONNREFUSED"
    )
      return true;
    cause = (cause as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * The data links a settled `partial` or `unknown` update maintenance still
 * owes once a finish of its update ended `committed`, applied under the
 * finish's root and recorded once on that maintenance. False when they were
 * not applied for a passing reason, or the maintenance record cannot be read:
 * the root stays held and a later check applies them. A passing reason is
 * tried again with a growing delay until {@link OWED_LINKS_RETRY_WINDOW_MS}
 * after the first failure, and then recorded as `failed`. The failures are
 * kept in the root's note, so a restart continues the window; a restart after
 * a longer stop starts it again.
 */
async function applyOwedFinishLinks(
  deps: AgentReleaseObserverDeps,
  update: ReleaseUpdateRecord,
  progress: ReleaseProgress,
  root: ReleaseRoot,
  signal: AbortSignal,
): Promise<boolean> {
  const maintenanceId = update.maintenanceId;
  if (maintenanceId === null) return true;
  const record = deps.maintenanceRelease(maintenanceId);
  if (record === "unreadable") {
    console.warn("The update's maintenance record cannot be read; its data links stay owed", {
      updateId: update.updateId,
      maintenanceId,
    });
    holdRoot(deps, root.leaseId, update.updateId, "maintenance_unreadable");
    return false;
  }
  clearRootHold(deps, root.leaseId, ["maintenance_unreadable"]);
  const release = record === "missing" ? null : record.release;
  if (
    record === "missing" ||
    record.state !== "settled" ||
    !release ||
    (release.outcome !== "partial" && release.outcome !== "unknown") ||
    release.hardlinks !== null
  )
    return true;
  const revisionId = progress.committedRevisionId ?? release.committedRevisionId;
  if (revisionId === null) return true;
  const note = rootNote(deps, root.leaseId);
  const pending = note?.links ?? null;
  if (pending && deps.now() < pending.lastFailureAt + owedLinksDelay(pending.failures))
    return false;
  let result: LinksResult;
  const current = deps.hardlinkPlan(revisionId);
  if (current === null) {
    console.warn("The finished generation's data links cannot be read", update.updateId);
    result = "failed";
  } else if (canonicalJson(current) === canonicalJson(deps.hardlinkPlan(update.from.revisionId)))
    result = "unchanged";
  else {
    // Whether this process tried before is decided before the call, so a
    // slow call never restarts the window of a running agent.
    const triedHere = deps.linkRootsTried.has(root.leaseId);
    deps.linkRootsTried.add(root.leaseId);
    const triedAt = deps.now();
    try {
      await deps.applyRootLinks({ owner: root.owner, revisionId, signal });
      result = "applied";
    } catch (error) {
      // The agent stops: the restarted agent applies them.
      if (signal.aborted) throw error;
      const now = deps.now();
      const continued =
        pending !== null &&
        (triedHere || triedAt - pending.lastFailureAt <= OWED_LINKS_RESUME_GAP_MS);
      const firstFailureAt = continued ? pending.firstFailureAt : now;
      const deadline = Math.min(root.owner.deadlineAt, firstFailureAt + OWED_LINKS_RETRY_WINDOW_MS);
      if (linksDeferrable(error) && now < deadline) {
        writeRootNote(deps, {
          version: 1,
          leaseId: root.leaseId,
          updateId: update.updateId,
          held: note?.held ?? null,
          links: {
            failures: continued ? pending.failures + 1 : 1,
            firstFailureAt,
            lastFailureAt: now,
          },
        });
        console.warn("The finished generation's data links are applied again later", error);
        return false;
      }
      console.warn("The finished generation's data links could not be applied", error);
      result = "failed";
    }
  }
  await deps.recordFinishLinks(maintenanceId, result);
  if (pending) {
    const current = rootNote(deps, root.leaseId);
    if (current) writeRootNote(deps, { ...current, links: null });
  }
  return true;
}

/**
 * Settles the finish and revert roots whose operation ended, here or before
 * a restart, without a known settlement of its own, from what the files
 * prove: an attempt under the root means the operation launched it, and the
 * usual observation concludes it; none means nothing of it happened, and the
 * root is released. A root whose records or attempt files cannot be read
 * stays held, and its note says why.
 */
async function settleOrphanRoots(deps: AgentReleaseObserverDeps, signal: AbortSignal) {
  forgetReleasedRoots(deps);
  for (const lease of deps.leases.listSync()) {
    if (lease.owner.executor !== "ops-agent" || !AGENT_ROOT_KINDS.has(lease.ownerKind)) continue;
    signal.throwIfAborted();
    try {
      const owner = executionRefSchema.parse(lease.owner);
      if (deps.rootOperationActive(owner.operationKey)) continue;
      let effect: AgentRootEffect;
      try {
        effect = await deps.rootEffect(owner);
      } catch (error) {
        signal.throwIfAborted();
        holdRoot(deps, lease.leaseId, null, "row_unreadable");
        throw error;
      }
      let attempts: ReleaseAttemptRecord[];
      try {
        attempts = services.listReleaseAttempts(deps.infraDir, effect.updateId);
      } catch (error) {
        holdRoot(deps, lease.leaseId, effect.updateId, "attempts_unreadable");
        throw error;
      }
      clearRootHold(deps, lease.leaseId, ["row_unreadable", "attempts_unreadable"]);
      const launched = attempts.find((attempt) => attempt.leaseId === lease.leaseId);
      if (launched) {
        if (effect.settlement !== "known")
          await deps.settleRoot(owner, {
            kind: "ops-result",
            result: { attemptId: launched.attemptId },
          });
        continue;
      }
      // No attempt names the root, so no helper runs for it; the root still
      // waits while any helper of its update runs.
      if (
        services.releaseHelperRunning(
          deps.infraDir,
          effect.updateId,
          await deps.runningHelperAttempts(signal),
        )
      )
        continue;
      // A known settlement here is one whose release a restart interrupted.
      if (effect.settlement !== "known")
        await deps.settleRoot(
          owner,
          effect.effectStarted
            ? {
                kind: "release-attempt-not-written",
                updateId: effect.updateId,
                leaseId: lease.leaseId,
              }
            : { kind: "not-started" },
        );
      const current = deps.leases.readSync(lease.leaseId);
      if (current) await releaseAgentRoot(deps, current);
    } catch (error) {
      signal.throwIfAborted();
      console.warn("A release root cannot be settled from its files; it stays held", {
        leaseId: lease.leaseId,
        error,
      });
    }
  }
}

/**
 * Records what an attempt under a finish or revert root ended with: its lease
 * children settle first, so a restart in between reads the same outcome again
 * and settles what is left; then the data links a finish owes, the container
 * and the root.
 */
async function concludeAgentAttempt(
  deps: AgentReleaseObserverDeps,
  input: {
    update: ReleaseUpdateRecord;
    own: readonly ReleaseAttemptRecord[];
    attempt: ReleaseAttemptRecord;
    progress: ReleaseProgress;
    root: ReleaseRoot;
  },
  signal: AbortSignal,
): Promise<void> {
  const { update, own, attempt, progress, root } = input;
  const outcome = progress.outcome;
  if (outcome === null) throw Error("The release attempt has no outcome");
  await settleReleaseAttemptChildren(deps, root, attempt, outcome, { step: true });
  const finishes =
    attempt.mode === "finish" ||
    (attempt.mode === "resolve" && own.some((value) => value.mode === "finish"));
  if (
    outcome === "committed" &&
    finishes &&
    !(await applyOwedFinishLinks(deps, update, progress, root, signal))
  )
    return;
  try {
    await removeReleaseHelper(deps, attempt.attemptId);
  } catch (error) {
    console.warn("Release helper container removal failed", attempt.attemptId, error);
  }
  const lease = deps.leases.readSync(root.leaseId);
  if (lease) await releaseAgentRoot(deps, lease);
}

/**
 * The agent's observer of the attempts it launched under a `release.finish`
 * or `release.revert` root, run at startup and on every check by whichever
 * agent runs, including one the attempt recreated. It looks at the newest
 * attempt of the newest update only, and only when the agent launched it
 * under a root that is not a release maintenance's (those observe their own).
 * For a host attempt it only repairs the public status from a terminal record.
 * It watches the helper and stops it once overdue; an attempt that ended
 * without an outcome is continued by one `resolve` under the same root, and
 * is otherwise `unknown`. Once the outcome is known, the attempt's children,
 * the data links a finish owes and the root are settled, and the root is
 * released. An update record or attempt that cannot be read stops it, with
 * every lease left held. Before that, a root whose operation ended without a
 * known settlement of its own (a restart, or a failure after its effect
 * began) is settled from the files.
 */
export async function observeAgentReleaseAttempts(
  deps: AgentReleaseObserverDeps,
  signal: AbortSignal,
): Promise<void> {
  await settleOrphanRoots(deps, signal);
  let update: ReleaseUpdateRecord | undefined;
  let attempts: ReleaseAttemptRecord[];
  try {
    // Throws when an update record that may be the newest cannot be read.
    services.openReleaseUpdate(deps.infraDir);
    update = services.listReleaseUpdates(deps.infraDir)[0];
    if (!update) return;
    attempts = services.listReleaseAttempts(deps.infraDir, update.updateId);
  } catch (error) {
    console.warn("Release update records cannot be read; no attempt is observed", error);
    return;
  }
  const attempt = attempts.at(-1);
  if (!attempt) return;
  if (attempt.launchedBy === "host-cli") {
    const { infraDir } = deps;
    const { updateId, attemptId } = attempt;
    const progress = services.readReleaseProgress(infraDir, updateId);
    if (progress?.attemptId !== attemptId || !progress.outcome) return;
    // The host may already have released its root. Serialize with admission
    // and defer to a newer holder even before it publishes its attempt file.
    const store = openLeaseStore({
      directory: leaseStoreDirectory(infraDir),
      purpose: "release-status",
    });
    await store.update((leases) => {
      if (
        leases.some(
          (lease) =>
            lease.leaseId !== attempt.leaseId &&
            (RELEASE_ROOT_KINDS as readonly string[]).includes(lease.ownerKind),
        )
      )
        return;
      const { update } = services.assertCurrentReleaseAttempt(infraDir, updateId, attemptId);
      services.writeUpdateStatus(infraDir, update, progress.outcome, progress.updatedAt);
    });
    return;
  }
  if (attempt.mode === "apply") return;
  let maintenanceLeases: ReadonlySet<string>;
  try {
    maintenanceLeases = deps.maintenanceLeaseIds();
  } catch (error) {
    // Whether the attempt is a maintenance's is not known: nothing of it is touched.
    console.warn("Maintenance records cannot be read; no attempt is observed", error);
    const lease = deps.leases.readSync(attempt.leaseId);
    if (lease && AGENT_ROOT_KINDS.has(lease.ownerKind))
      holdRoot(deps, lease.leaseId, update.updateId, "maintenance_unreadable");
    return;
  }
  if (maintenanceLeases.has(attempt.leaseId)) return;
  clearRootHold(deps, attempt.leaseId, ["maintenance_unreadable"]);
  const own = attempts.filter((value) => value.leaseId === attempt.leaseId);
  if (!own.some((value) => value.mode === "finish" || value.mode === "revert")) return;
  const lease = deps.leases.readSync(attempt.leaseId);
  if (!lease || !AGENT_ROOT_KINDS.has(lease.ownerKind)) {
    // The root was released after the outcome was recorded; only a container may be left.
    await removeReleaseHelper(deps, attempt.attemptId).catch((error: unknown) =>
      console.warn("Release helper container removal failed", attempt.attemptId, error),
    );
    return;
  }
  const root: ReleaseRoot = {
    leaseId: lease.leaseId,
    owner: executionRefSchema.parse(lease.owner),
    ownerKind: lease.ownerKind as ReleaseRootKind,
    targets: lease.targets,
    step: null,
  };
  const updateId = update.updateId;
  const conclude = (target: ReleaseAttemptRecord, progress: ReleaseProgress) =>
    concludeAgentAttempt(
      deps,
      { update: update as ReleaseUpdateRecord, own, attempt: target, progress, root },
      signal,
    );
  let observation = await observeReleaseAttempt(deps, updateId, attempt, root.owner.deadlineAt);
  if (observation.state === "overdue") {
    await stopReleaseHelper(deps, attempt.attemptId);
    observation = await observeReleaseAttempt(deps, updateId, attempt, root.owner.deadlineAt);
  }
  if (observation.state === "running" || observation.state === "overdue") return;
  if (observation.state === "exited") return conclude(attempt, observation.progress);
  await settleReleaseAttemptChildren(deps, root, attempt, "unknown", { step: false });
  try {
    await removeReleaseHelper(deps, attempt.attemptId);
  } catch (error) {
    console.warn("Release helper container removal failed", attempt.attemptId, error);
  }
  const unknown = async (target: ReleaseAttemptRecord, message: string) => {
    services.writeLauncherOutcome(deps.infraDir, {
      updateId,
      attemptId: target.attemptId,
      outcome: "unknown",
      message,
    });
    const progress = services.readReleaseProgress(deps.infraDir, updateId);
    if (!progress) throw Error("The release attempt's outcome is not recorded");
    await conclude(target, progress);
  };
  // One resolve per root, counted from the attempt files, and never while a
  // helper of the update runs.
  if (!own.some((value) => value.mode === "resolve")) {
    let helperRunning: boolean;
    try {
      helperRunning = services.releaseHelperRunning(
        deps.infraDir,
        updateId,
        await deps.runningHelperAttempts(signal),
      );
    } catch (error) {
      signal.throwIfAborted();
      console.warn("Whether a helper of the update runs is not known; nothing is launched", error);
      return;
    }
    if (helperRunning) return;
    try {
      await launchReleaseAttempt(deps, {
        update,
        mode: "resolve",
        root,
        cancelled: () => false,
        signal,
      });
      return;
    } catch (error) {
      // The agent stops: nothing is final; the restarted agent observes the update again.
      if (signal.aborted) throw error;
      if (error instanceof ReleaseAttemptNotStarted) {
        const resolve = services
          .listReleaseAttempts(deps.infraDir, updateId)
          .find((value) => value.attemptId === error.attempt.attemptId);
        if (!resolve) throw Error("The resolve attempt is not recorded");
        return unknown(resolve, "The resolve attempt's helper could not be started");
      }
      console.warn("No resolve attempt of the release update may start", updateId, error);
    }
  }
  signal.throwIfAborted();
  return unknown(attempt, "The release helper exited without an outcome");
}
