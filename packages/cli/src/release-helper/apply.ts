/**
 * `apply` mode: verify the candidate's images and the original generation,
 * read the database fingerprint, render and commit the candidate's
 * generation, migrate, replace the affected services and soak them. Success
 * is `committed`. A failure ends by the fingerprint: `contained` restores,
 * `rolled_back` restores and recreates the replaced services from the
 * original generation, `partial` keeps the committed generation, `unknown` does nothing more. A restore that finds
 * another generation current ends `unknown`, and so does an apply that finds
 * this update's own commit current.
 *
 * Each phase is an entry point of its own, so `resolve` mode continues an
 * interrupted attempt from the phase it observed.
 */
import { chmodSync, renameSync } from "node:fs";
import { join } from "node:path";
import {
  RELEASE_PROGRESS_MESSAGE_BYTES,
  type ReleaseAttemptRecord,
  type ReleaseOutcome,
  type ReleasePlanRecord,
  type ReleaseProgress,
  type ReleaseUpdateRecord,
  releasePlanRecordSchema,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import {
  type AttemptLease,
  adoptAttemptLease,
  commitRevisionId,
  type HelperClock,
  systemClock,
} from "./attempt";
import { decideInterruptedMigration, migrateDatabase } from "./migrate";
import {
  candidateHead,
  failureOutcome,
  type RestoreResult,
  readDecidingFingerprint,
  restoreOriginal,
} from "./outcome";
import { retireLegacyAgent, stackContainers } from "./plan";
import { ProgressWriter } from "./progress";
import { candidateEngineHolds, helperDocker, renderCandidate } from "./render";
import {
  affectedServices,
  observeVerified,
  replaceServices,
  rollbackServices,
  soakServices,
} from "./replace";

const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const API = coreServices.CORE_SERVICE_ID.api;
/** The service phases of a replacement that a rollback undoes. */
const REPLACEMENT_PHASES = new Set(["recreate_attempted", "verified"]);
/**
 * The phases a rollback (of this attempt or an interrupted one) has still to
 * finish: replaced services, and those whose rollback was cut short or failed.
 * A `rollback_failed` service is retried only when a `resolve` attempt resumes
 * an attempt interrupted between that record and its outcome; a failed retry
 * is final, and the update ends `unknown` with nothing more attempted.
 */
const ROLLBACK_PENDING_PHASES = new Set([
  ...REPLACEMENT_PHASES,
  "rollback_attempted",
  "removal_attempted",
  "rollback_failed",
]);
/** Every phase of a service an update has touched: replaced, or rolled back after. */
const TOUCHED_PHASES = new Set([...ROLLBACK_PENDING_PHASES, "rolled_back", "removed"]);

export function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  let line = text.split(/\r?\n/).find((value) => value.trim()) ?? "failed";
  while (Buffer.byteLength(line) > RELEASE_PROGRESS_MESSAGE_BYTES) line = line.slice(0, -1);
  return line;
}

function readPlan(infraDir: string, update: ReleaseUpdateRecord): ReleasePlanRecord {
  // Host updates publish their plan with the update. A later preview of the
  // same release must never change what an apply or its recovery uses.
  const directory =
    update.maintenanceId === null
      ? coreServices.releaseUpdateDirectory(infraDir, update.updateId)
      : coreServices.releasePlanDirectory(infraDir, update.to.manifestDigest);
  const plan = releasePlanRecordSchema.parse(
    coreServices.readReleaseRecord(join(directory, "plan.json")),
  );
  if (plan.version !== update.version)
    throw Error("The release plan uses another interface version");
  return plan;
}

/**
 * Every image of the candidate's five and of its plan is on the host, the
 * helper's own as the update names it, and the original generation is
 * current.
 */
async function verify(
  infraDir: string,
  update: ReleaseUpdateRecord,
  plan: ReleasePlanRecord,
): Promise<void> {
  const release = coreServices.parseReleaseManifest(update.to.manifest, update.to.imagePrefix);
  const references = new Set([
    ...coreServices.RELEASE_IMAGE_NAMES.map((name) => release.images[name]),
    ...plan.images,
  ]);
  for (const reference of references) {
    let id: string;
    try {
      id = (await helperDocker(["image", "inspect", "--format", "{{.Id}}", reference])).trim();
    } catch {
      throw Error(`Image ${reference} is not on the host`);
    }
    if (!IMAGE_ID.test(id)) throw Error(`Image ${reference} has no readable id`);
    if (reference === release.images.cli && id !== update.to.helperImageId)
      throw Error(`Image ${reference} is not the helper image the update names`);
  }
  if (coreServices.currentConfigurationGeneration(infraDir) !== update.from.revisionId)
    throw Error("The current configuration generation is not the update's original");
}

/**
 * Whether a generation is this update's commit that no progress recorded (a
 * helper stopped between the commit and its progress record): its revision
 * id is the one an attempt of the update commits under
 * ({@link commitRevisionId}), and it pins the update's candidate. Another
 * generation pinning the same release is not. Throws when the update's
 * attempt files cannot be read.
 */
export function unrecordedCommit(
  infraDir: string,
  update: ReleaseUpdateRecord,
  revisionId: string,
): boolean {
  const ownId = coreServices
    .listReleaseAttempts(infraDir, update.updateId)
    .some((attempt) => commitRevisionId(update.updateId, attempt.attemptId) === revisionId);
  if (!ownId) return false;
  try {
    const release = coreServices.readGenerationRelease(infraDir, revisionId);
    return release !== null && `sha256:${release.manifestDigest}` === update.to.manifestDigest;
  } catch {
    return false;
  }
}

/**
 * Whether the current generation is one this update committed: the one an
 * earlier attempt's progress names, or, when no progress names one, an
 * {@link unrecordedCommit}. Throws when the update's attempt files cannot be
 * read.
 */
function ownCommit(
  infraDir: string,
  update: ReleaseUpdateRecord,
  current: string,
  earlierCommit: string | null,
): boolean {
  if (current === earlierCommit) return true;
  return earlierCommit === null && unrecordedCommit(infraDir, update, current);
}

/** One attempt of an update while it runs: its lease, progress and the services its final observation covers. */
export interface AttemptRun {
  rootDir: string;
  infraDir: string;
  update: ReleaseUpdateRecord;
  attemptId: string;
  lease: AttemptLease;
  progress: ProgressWriter;
  signal: AbortSignal;
  clock: HelperClock;
  observed: string[];
  /**
   * Whether a failure that leaves the database as it was restores the
   * original generation. A finish keeps the committed generation instead and
   * ends `partial`.
   */
  restoreOnFailure: boolean;
}

/**
 * What a failure is decided and restored by: the fingerprint before the
 * update, the generation this update committed (null when the pointer need
 * not move back) and the API container the migration stopped.
 */
export interface AttemptState {
  before: coreServices.DatabaseFingerprint;
  committedRevisionId: string | null;
  stoppedApiContainerId: string | null;
}

type Decision = { outcome: ReleaseOutcome; message: string | null };

function updateStatus(run: AttemptRun, outcome: ReleaseOutcome | null): void {
  coreServices.writeUpdateStatus(
    run.infraDir,
    run.update,
    outcome,
    new Date(run.clock.now()).toISOString(),
  );
}

/**
 * Moves a `progress.json` that cannot be read aside, as
 * `progress.unreadable-<attemptId>.json` (mode 0600) named by the attempt
 * that found it, before that attempt's first record replaces it. Best effort:
 * the outcome does not depend on it.
 */
function keepUnreadableProgress(infraDir: string, updateId: string, attemptId: string): void {
  const directory = coreServices.releaseUpdateDirectory(infraDir, updateId);
  const kept = join(directory, `progress.unreadable-${attemptId}.json`);
  try {
    renameSync(join(directory, "progress.json"), kept);
    chmodSync(kept, 0o600);
  } catch {
    // The new progress replaces the unreadable bytes.
  }
}

/**
 * Adopts the attempt's lease, reads the progress an earlier attempt left
 * (null when there is none or it cannot be read, `unreadable` telling the
 * two apart), and records `phase`. A function instead records nothing: it
 * gives, from that progress, the phase this attempt's records carry until it
 * records its own, so a revert's step survives an attempt that ends before
 * its first step. `seed` carries that progress over into this attempt's.
 */
export async function beginAttempt(input: {
  rootDir: string;
  attempt: ReleaseAttemptRecord;
  update: ReleaseUpdateRecord;
  signal: AbortSignal;
  clock: HelperClock;
  phase: string | ((earlier: Readonly<ReleaseProgress> | null) => string);
  seed: boolean;
}): Promise<{ run: AttemptRun; earlier: ReleaseProgress | null; unreadable: boolean }> {
  const { rootDir, attempt, update, clock } = input;
  const infraDir = join(rootDir, "infra", "docker");
  const lease = await adoptAttemptLease({ infraDir, attempt, clock });
  // Read before this attempt's first progress record replaces it.
  let earlier: ReleaseProgress | null = null;
  let unreadable = false;
  try {
    earlier = coreServices.readReleaseProgress(infraDir, update.updateId);
  } catch {
    unreadable = true;
    keepUnreadableProgress(infraDir, update.updateId, attempt.attemptId);
  }
  const run: AttemptRun = {
    rootDir,
    infraDir,
    update,
    attemptId: attempt.attemptId,
    lease,
    progress: new ProgressWriter(
      infraDir,
      attempt,
      clock,
      input.seed ? earlier : null,
      typeof input.phase === "function" ? input.phase(earlier) : undefined,
    ),
    signal: input.signal,
    clock,
    observed: [...coreServices.RELEASE_PINNED_SERVICE_IDS],
    restoreOnFailure: true,
  };
  updateStatus(run, null);
  if (typeof input.phase === "string")
    run.progress.record({
      phase: unreadable
        ? "unreadable"
        : ((input.seed ? coreServices.preCommitPhase(earlier) : null) ?? input.phase),
    });
  return { run, earlier, unreadable };
}

/** Observes the services, records the outcome, writes the status file and settles the lease. */
export async function endAttempt(
  run: AttemptRun,
  outcome: ReleaseOutcome,
  message: string | null,
): Promise<ReleaseOutcome> {
  let final = outcome;
  let text = message;
  try {
    await run.progress.observeServices(run.observed);
  } catch (error) {
    if (outcome !== "contained" || !coreServices.preCommitPhase(run.progress.current))
      final = "unknown";
    text = messageOf(`The services could not be observed: ${messageOf(error)}`);
  }
  // Before stopping the old service, leave the update open for finish. A crash
  // during retirement must not let a resumed soak roll back without that service.
  if (final === "committed") {
    try {
      await retireLegacyAgent(run.infraDir, () => {
        forward(run);
        if (run.progress.current.outcome !== "partial") run.progress.record({ outcome: "partial" });
      });
    } catch (error) {
      final = "partial";
      text = messageOf(`Could not retire the old operations service: ${messageOf(error)}`);
    }
  }
  run.progress.record({ outcome: final, message: text });
  updateStatus(run, final);
  await run.lease.settle(final);
  return final;
}

function forward(run: AttemptRun): void {
  run.lease.forward();
  run.signal.throwIfAborted();
}

function observe(run: AttemptRun, serviceIds: readonly string[]): void {
  run.observed = [...new Set([...run.observed, ...serviceIds])];
}

function committedOf(state: AttemptState): string {
  if (state.committedRevisionId === null) throw Error("No configuration generation was committed");
  return state.committedRevisionId;
}

/**
 * The services the committed generation still has to replace, in
 * self-update order: the affected set and every service a replacement was
 * attempted for, less each one recorded `verified` whose container the
 * committed generation created.
 */
export async function pendingServices(
  infraDir: string,
  revisionId: string,
  services: readonly { id: string; phase: string }[],
): Promise<string[]> {
  const createdByCommit = new Set(
    (await stackContainers(infraDir))
      .filter((container) => container.revisionId === revisionId)
      .map((container) => container.serviceId),
  );
  const done = new Set(
    services
      .filter((service) => service.phase === "verified" && createdByCommit.has(service.id))
      .map((service) => service.id),
  );
  const attempted = services
    .filter((service) => REPLACEMENT_PHASES.has(service.phase))
    .map((service) => service.id);
  const affected = await affectedServices(infraDir, revisionId);
  const pending = [...new Set([...affected, ...attempted])].filter((id) => !done.has(id));
  return pending.length === 0 ? [] : coreServices.selfUpdateServiceOrder(pending);
}

async function renderAndCommit(
  run: AttemptRun,
  state: AttemptState,
  engineHolds: coreServices.EngineHold[],
): Promise<Decision> {
  run.progress.record({ phase: "rendering" });
  const committed = (revisionId: string) => {
    state.committedRevisionId = revisionId;
    run.progress.record({ committedRevisionId: revisionId, phase: "committed" });
  };
  let render: Awaited<ReturnType<typeof renderCandidate>>;
  try {
    render = await renderCandidate({
      rootDir: run.rootDir,
      update: run.update,
      commit: true,
      engineHolds,
      expectedCurrentRevisionId: run.update.from.revisionId,
      revisionId: commitRevisionId(run.update.updateId, run.attemptId),
    });
  } catch (error) {
    if (
      error instanceof coreServices.ConfigurationGenerationError &&
      error.result.outcome === "committed"
    )
      committed(error.result.revisionId);
    throw error;
  }
  committed(render.revisionId);
  return migrate(run, state, false);
}

async function migrate(
  run: AttemptRun,
  state: AttemptState,
  interrupted: boolean,
): Promise<Decision> {
  const revisionId = committedOf(state);
  const { infraDir, update, lease, progress, signal, clock } = run;
  const migration = interrupted
    ? await decideInterruptedMigration({
        infraDir,
        update,
        before: state.before,
        lease,
        progress,
        clock,
      })
    : await migrateDatabase({
        infraDir,
        update,
        committedRevisionId: revisionId,
        before: state.before,
        lease,
        progress,
        stoppedApi: (containerId) => {
          state.stoppedApiContainerId = containerId;
        },
        signal,
        clock,
      });
  if (migration === "unknown")
    return { outcome: "unknown", message: "The database migration's outcome is unknown" };
  if (migration === "restored")
    return { outcome: "contained", message: "The database migration did not complete" };
  forward(run);
  return replace(
    run,
    state,
    await pendingServices(infraDir, revisionId, progress.current.services),
  );
}

type Replacement = Awaited<ReturnType<typeof replaceServices>>;

async function replace(
  run: AttemptRun,
  state: AttemptState,
  pending: readonly string[],
): Promise<Decision> {
  observe(run, pending);
  const replacement = await replaceServices({
    infraDir: run.infraDir,
    revisionId: committedOf(state),
    serviceIds: pending,
    lease: run.lease,
    progress: run.progress,
    signal: run.signal,
    clock: run.clock,
  });
  if (replacement.failed !== null) {
    run.progress.record({ failedService: replacement.failed });
    throw Error(replacement.message ?? `${replacement.failed} failed`);
  }
  forward(run);
  return soak(run, state, replacement);
}

/**
 * Soaks every service recorded `verified`: those this attempt replaced and
 * those an earlier one did. An earlier one is soaked in its current
 * container only when the committed generation of this installation created
 * it; any other, or another installation's container in the stack, fails the
 * soak before it starts.
 */
async function soak(
  run: AttemptRun,
  state: AttemptState,
  replacement: Replacement | null,
): Promise<Decision> {
  const serviceIds = run.progress.current.services
    .filter((service) => service.phase === "verified")
    .map((service) => service.id);
  observe(run, serviceIds);
  const resumed = serviceIds.filter((id) => replacement?.containerIds[id] === undefined);
  const earlier = await observeVerified(resumed, run.clock);
  if (resumed.length > 0) {
    const revisionId = committedOf(state);
    const created = new Map(
      (await stackContainers(run.infraDir))
        .filter((container) => container.revisionId === revisionId)
        .map((container) => [container.serviceId, container.containerId]),
    );
    // A service without a readable container fails the soak itself.
    const stray = resumed.find(
      (id) =>
        earlier.containerIds[id] !== undefined && created.get(id) !== earlier.containerIds[id],
    );
    if (stray !== undefined) {
      run.progress.record({ failedService: stray });
      throw Error(`${stray}'s container is not the one the committed generation created`);
    }
  }
  const result = await soakServices({
    infraDir: run.infraDir,
    serviceIds,
    verifiedAt: { ...earlier.verifiedAt, ...replacement?.verifiedAt },
    restartCounts: { ...earlier.restartCounts, ...replacement?.restartCounts },
    containerIds: { ...earlier.containerIds, ...replacement?.containerIds },
    beforePoll: () => forward(run),
    progress: run.progress,
    signal: run.signal,
    clock: run.clock,
  });
  if (result.failed !== null) {
    run.progress.record({ failedService: result.failed });
    throw Error(result.message ?? `${result.failed} failed`);
  }
  return { outcome: "committed", message: null };
}

async function forwardFrom(
  run: AttemptRun,
  state: AttemptState,
  steps: () => Promise<Decision>,
): Promise<ReleaseOutcome> {
  let decided: Decision | null = null;
  let failure: unknown = null;
  try {
    decided = await steps();
  } catch (error) {
    failure = error;
  }
  return conclude(run, state, decided, failure);
}

/**
 * Verifies, reads the fingerprint, renders and commits, then migrates,
 * replaces and soaks. A failure before the commit ends `contained`.
 */
export async function continueFromVerify(run: AttemptRun): Promise<ReleaseOutcome> {
  if (!coreServices.preCommitPhase(run.progress.current))
    run.progress.record({ phase: "verifying" });
  try {
    const plan = readPlan(run.infraDir, run.update);
    run.observed = [...plan.recreate];
    await verify(run.infraDir, run.update, plan);
  } catch (error) {
    return endAttempt(run, "contained", messageOf(error));
  }
  const before = await readDecidingFingerprint(run.infraDir, run.update, run.clock);
  if (!before) return endAttempt(run, "contained", "The database fingerprint could not be read");
  run.progress.record({
    fingerprintBefore: {
      newestMigrationAt: before.newestMigrationAt,
      extensionMigrations: { ...before.extensionMigrations },
    },
  });
  let engineHolds: coreServices.EngineHold[];
  try {
    forward(run);
    engineHolds = await candidateEngineHolds({ rootDir: run.rootDir, update: run.update });
    // Check ownership before rendering, without disturbing the current release.
    await stackContainers(run.infraDir);
    forward(run);
  } catch (error) {
    return endAttempt(run, "contained", messageOf(error));
  }
  const state: AttemptState = { before, committedRevisionId: null, stoppedApiContainerId: null };
  return forwardFrom(run, state, () => renderAndCommit(run, state, engineHolds));
}

/**
 * Migrates against the committed generation, then replaces and soaks.
 * `interrupted`: an earlier attempt's migration was cut short, so leftover
 * migration containers are stopped and the fingerprint decides instead.
 */
export function continueFromMigration(
  run: AttemptRun,
  state: AttemptState,
  options: { interrupted: boolean },
): Promise<ReleaseOutcome> {
  return forwardFrom(run, state, () => migrate(run, state, options.interrupted));
}

/** Replaces the services still pending, then soaks every verified one. */
export function continueReplacement(
  run: AttemptRun,
  state: AttemptState,
  pending: readonly string[],
): Promise<ReleaseOutcome> {
  return forwardFrom(run, state, () => replace(run, state, pending));
}

/**
 * Soaks every verified service again. The caller has found nothing pending
 * ({@link pendingServices}); each service is checked again as the soak takes it.
 */
export function continueSoak(run: AttemptRun, state: AttemptState): Promise<ReleaseOutcome> {
  return forwardFrom(run, state, () => soak(run, state, null));
}

/** Decides the outcome of a failure by the fingerprint and restores, as after any failure. */
export function continueRestore(
  run: AttemptRun,
  state: AttemptState,
  message: string,
): Promise<ReleaseOutcome> {
  return conclude(run, state, null, Error(message));
}

/**
 * Ends the attempt: a decided outcome stands, a failure is decided by the
 * fingerprint. A partial update keeps the committed generation. Services an
 * interrupted rollback left behind count as replaced: one it was rolling back
 * or failed to roll back is rolled back again.
 */
async function conclude(
  run: AttemptRun,
  state: AttemptState,
  decision: Decision | null,
  failure: unknown,
): Promise<ReleaseOutcome> {
  const { infraDir, update, lease, progress, signal, clock } = run;
  const servicesIn = (phases: ReadonlySet<string>) =>
    progress.current.services
      .filter((service) => phases.has(service.phase))
      .map((service) => service.id);
  const touched = servicesIn(TOUCHED_PHASES);
  const toRollBack = servicesIn(ROLLBACK_PENDING_PHASES);
  let decided = decision;
  if (!decided) {
    const after = await readDecidingFingerprint(infraDir, update, clock);
    decided = {
      outcome: failureOutcome({
        before: state.before,
        after,
        replacedAny: touched.length > 0,
        candidateHead: candidateHead(update),
      }),
      message: messageOf(failure),
    };
  }
  const { message } = decided;
  // A finish never moves the pointer back: the committed generation stays current.
  const outcome =
    !run.restoreOnFailure && (decided.outcome === "contained" || decided.outcome === "rolled_back")
      ? "partial"
      : decided.outcome;
  if (outcome === "contained" || outcome === "rolled_back") {
    if (
      outcome === "contained" &&
      state.committedRevisionId === null &&
      state.stoppedApiContainerId === null
    )
      return endAttempt(run, outcome, message);
    progress.record({ phase: "restoring" });
    let restore: RestoreResult;
    try {
      restore = await restoreOriginal({
        infraDir,
        update,
        // A replaced API container is recreated from the original generation instead.
        stoppedApiContainerId: touched.includes(API) ? null : state.stoppedApiContainerId,
        committedRevisionId: state.committedRevisionId,
        lease,
      });
    } catch (error) {
      return endAttempt(run, "unknown", messageOf(`The restore failed: ${messageOf(error)}`));
    }
    const routes =
      restore.routesRestored === false
        ? "the original generation recorded no Traefik routes to restore"
        : null;
    const noted = (text: string | null) =>
      routes === null ? text : messageOf(text === null ? routes : `${text}; ${routes}`);
    // The original generation is not current again, so the update stays open.
    if (restore.conflict)
      return endAttempt(
        run,
        "unknown",
        messageOf(
          `${message ?? "The update failed"}; another configuration generation became current, so the original was not restored`,
        ),
      );
    if (outcome === "contained") return endAttempt(run, outcome, noted(message));
    const rolledBack = await rollbackServices({
      infraDir,
      fromRevisionId: update.from.revisionId,
      serviceIds: toRollBack,
      lease,
      progress,
      signal,
      clock,
    });
    if (!rolledBack)
      return endAttempt(
        run,
        "unknown",
        noted(messageOf(`${message}; a service could not be rolled back`)),
      );
    return endAttempt(run, outcome, noted(message));
  }
  // A finish whose migration failed with the database unchanged starts the API it stopped again.
  if (
    outcome === "partial" &&
    decided.outcome === "contained" &&
    state.stoppedApiContainerId !== null
  ) {
    try {
      lease.restoring();
      await helperDocker(["start", state.stoppedApiContainerId]);
    } catch (error) {
      return endAttempt(
        run,
        "unknown",
        messageOf(
          `${message ?? "The update failed"}; the API could not be started again: ${messageOf(error)}`,
        ),
      );
    }
  }
  return endAttempt(run, outcome, message);
}

export async function runApplyMode(input: {
  rootDir: string;
  attempt: ReleaseAttemptRecord;
  update: ReleaseUpdateRecord;
  signal: AbortSignal;
  clock?: HelperClock;
}): Promise<ReleaseOutcome> {
  const { update } = input;
  const clock = input.clock ?? systemClock;
  const { run, earlier, unreadable } = await beginAttempt({
    ...input,
    clock,
    phase: "verifying",
    seed: false,
  });
  if (unreadable)
    return endAttempt(
      run,
      "unknown",
      "Restore the unreadable update progress and run openmapx update finish.",
    );
  const earlierCommit = earlier?.committedRevisionId ?? null;
  let currentRevisionId: string | null = null;
  try {
    currentRevisionId = coreServices.currentConfigurationGeneration(run.infraDir);
  } catch {
    // `verify` refuses a pointer it cannot read.
  }
  let own = false;
  try {
    own =
      currentRevisionId !== null &&
      currentRevisionId !== update.from.revisionId &&
      ownCommit(run.infraDir, update, currentRevisionId, earlierCommit);
  } catch (error) {
    return endAttempt(
      run,
      "unknown",
      messageOf(`The update's attempts could not be read: ${messageOf(error)}`),
    );
  }
  if (own && currentRevisionId !== null) {
    // An interrupted attempt is continued by `resolve`, never by applying again.
    run.progress.record({ committedRevisionId: currentRevisionId });
    return endAttempt(
      run,
      "unknown",
      "The configuration generation this update committed is already current; apply does not run again",
    );
  }
  return continueFromVerify(run);
}
