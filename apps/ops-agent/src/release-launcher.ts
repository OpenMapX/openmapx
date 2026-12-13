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
} from "@openmapx/core/build-artifacts";
import {
  canonicalJson,
  type ExecutionRef,
  executionRefSchema,
  RELEASE_HELPER_CONTAINER_LABEL,
  RELEASE_HELPER_IMAGE_LABEL,
  RELEASE_HELPER_STOP_GRACE_MS,
  RELEASE_ROOT_KINDS,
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

/**
 * Repairs the public status of the host operator's newest release attempt
 * from its terminal record, run at startup and on every check. The host CLI
 * applies, finishes and reverts releases; a host attempt killed after it
 * recorded its outcome but before it wrote the status leaves that status
 * behind. Attempts under a release maintenance are observed by that
 * maintenance. An update record or attempt that cannot be read stops it.
 */
export async function observeHostReleaseAttempts(
  deps: Pick<ReleaseLauncherDeps, "infraDir">,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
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
  if (attempt?.launchedBy !== "host-cli") return;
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
          (lease.ownerKind === "release.apply" ||
            (RELEASE_ROOT_KINDS as readonly string[]).includes(lease.ownerKind)),
      )
    )
      return;
    const { update } = services.assertCurrentReleaseAttempt(infraDir, updateId, attemptId);
    services.writeUpdateStatus(infraDir, update, progress.outcome, progress.updatedAt);
  });
}
