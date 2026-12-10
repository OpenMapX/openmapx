/** The agent's configuration maintenance: one record per maintenance id in its
 * private state, changed only through the core transition table. Every effect
 * runs after the record that names it attempted is written; a restart never
 * starts an attempted step again. */
import {
  type ControlInstallation,
  readPrivateRecord,
  releaseCommitRevisionId,
  writePrivateRecord,
} from "@openmapx/core/build-artifacts";
import {
  type HandoffProgress,
  handoffProgressSchema,
  isReleaseMaintenance,
  type MaintenanceEffect,
  type MaintenanceEvent,
  type MaintenanceFenceOutcome,
  type MaintenanceRecord,
  type MaintenanceStepOutcome,
  MaintenanceTransitionRefused,
  type ReleaseAttemptRecord,
  type ReleaseOutcome,
  type ReleaseProgress,
  releaseLinksOwed,
  toMaintenanceResult,
  transitionMaintenance,
} from "@openmapx/core/ops";
import { z } from "zod";
import {
  maintenanceFileName as fileName,
  type MaintenanceFile,
  maintenanceFileSchema,
  MAINTENANCE_NAMESPACE as NAMESPACE,
  parseMaintenanceFile,
} from "../../../packages/core/src/build-artifacts/maintenance-file";
import { installationState } from "../../../packages/core/src/build-artifacts/private-records";
import type { DataConfigurationFenceReceipt } from "../../../packages/core/src/services/data-manager/contracts/configuration-maintenance";
import type { PersistedOpsJob } from "./journal";
import type { OwnedServiceSnapshot } from "./owned-services";
import {
  type LaunchedReleaseAttempt,
  ReleaseAttemptNotStarted,
  ReleaseLinksDeferred,
  type ReleaseObservation,
} from "./release-launcher";

export type { MaintenanceFile };

const MAX_RECORDS = 64;

/** What one step reported. `result` is the generation step's apply result. */
interface MaintenanceStepResult {
  outcome: MaintenanceStepOutcome;
  appliedRevisionId?: string;
  result?: unknown;
}

/** The host effects a maintenance runs. Each step runs as a child of the
 * maintenance's lease, recorded before its effect. */
export interface MaintenanceAdapters {
  /** Records the data-manager fence child in the lease, then asks data-manager to prepare. */
  prepareFence(file: MaintenanceFile, signal: AbortSignal): Promise<DataConfigurationFenceReceipt>;
  /** Whether the fence child was recorded in the lease, so data-manager may hold a fence. */
  fenceDelegated(file: MaintenanceFile): Promise<boolean>;
  settleFence(
    file: MaintenanceFile,
    outcome: MaintenanceFenceOutcome,
    signal: AbortSignal,
  ): Promise<DataConfigurationFenceReceipt>;
  runStep(
    file: MaintenanceFile,
    ordinal: number,
    signal: AbortSignal,
    emitLog: (stream: "stdout" | "stderr", message: string) => void,
  ): Promise<MaintenanceStepResult>;
  /** Starts the helper container; returns its id when Docker answered. */
  launchHelper(file: MaintenanceFile, signal: AbortSignal): Promise<{ containerId: string | null }>;
  /** The helper container; `created` when Docker created it and never started it. */
  findHelper(handoffId: string): Promise<{
    id: string;
    running: boolean;
    created: boolean;
    exitCode: number | null;
  } | null>;
  removeHelper(containerId: string): Promise<void>;
  /** Whether the helper adopted its lease child, which it does before its first effect. */
  helperAdopted(record: MaintenanceRecord): boolean;
  /** Settles the handoff's lease children from the helper's known outcome. */
  settleHandoff(file: MaintenanceFile, outcome: MaintenanceStepOutcome): Promise<void>;
  cancelLease(file: MaintenanceFile): Promise<void>;
  /** Whether the maintenance's lease is still in the store. */
  leaseHeld(file: MaintenanceFile): boolean;
  /** Releases the lease once every child settled; does nothing when it is gone. */
  releaseLease(file: MaintenanceFile): Promise<void>;
  /** The release helper's launcher side, for a release maintenance. */
  release?: ReleaseMaintenanceAdapters;
  now(): Date;
}

/** How a release maintenance launches and observes the candidate's release helper. */
export interface ReleaseMaintenanceAdapters {
  /** Launches an attempt of the maintenance's update: the first `apply`
   * (writing the update record unless it exists), or the one `resolve`. */
  launch(
    file: MaintenanceFile,
    input: { mode: "apply" | "resolve"; cancelled(): boolean; signal: AbortSignal },
  ): Promise<LaunchedReleaseAttempt>;
  /** The update this maintenance started, once its record was written. */
  findUpdate(file: MaintenanceFile): string | null;
  /** The update's attempts, oldest first. */
  attempts(updateId: string): ReleaseAttemptRecord[];
  observe(
    file: MaintenanceFile,
    updateId: string,
    attempt: ReleaseAttemptRecord,
  ): Promise<ReleaseObservation>;
  stop(attemptId: string): Promise<void>;
  remove(attemptId: string): Promise<void>;
  /** Settles the attempt's helper child and, with `step`, the step child above it. */
  settleChildren(
    file: MaintenanceFile,
    attempt: ReleaseAttemptRecord,
    outcome: ReleaseOutcome,
    options: { step: boolean },
  ): Promise<void>;
  writeLauncherOutcome(input: {
    updateId: string;
    attemptId: string;
    outcome: "contained" | "unknown";
    message: string;
  }): void;
  readProgress(updateId: string): ReleaseProgress | null;
  currentRevisionId(): string | null;
  /** Applies the committed generation's data links under the maintenance's
   * lease when they differ from the previous generation's. */
  applyHardlinks(
    file: MaintenanceFile,
    revisionId: string,
    signal: AbortSignal,
  ): Promise<"unchanged" | "applied" | "failed">;
  /** Observes the attempts the agent launched under a finish or revert root;
   * the attempts of a maintenance are not among them. */
  observeAgentAttempts?(signal: AbortSignal): Promise<void>;
}

/** The data-manager refused the fence without writing it; its child settled without effect. */
export class MaintenanceFenceRefused extends Error {
  constructor() {
    super("Data-manager refused the configuration fence");
    this.name = "MaintenanceFenceRefused";
  }
}

/** Data-manager refused the fence settlement for good: it has no such fence or
 * settled it otherwise. Sending it again cannot succeed. */
export class MaintenanceSettlementRefused extends Error {
  constructor(cause: unknown) {
    super("Data-manager refused the configuration fence settlement", { cause });
    this.name = "MaintenanceSettlementRefused";
  }
}

export interface MaintenanceApplyOutcome {
  outcome: "committed" | "contained" | "running" | "unknown";
  record: MaintenanceRecord;
  generation: unknown;
}

/** The message of a release refusal (`release_refused`); undefined for any other error. */
function refusalMessage(error: unknown): string | undefined {
  return error instanceof Error &&
    (error as { errorClass?: unknown }).errorClass === "release_refused" &&
    error.message
    ? error.message
    : undefined;
}

const progressName = (maintenanceId: string) => `${z.uuid().parse(maintenanceId)}.handoff.json`;

export function readMaintenance(
  installation: ControlInstallation,
  maintenanceId: string,
): MaintenanceFile {
  return parseMaintenanceFile(
    readPrivateRecord(installationState(installation), NAMESPACE, fileName(maintenanceId)),
    maintenanceId,
  );
}

/** Maintenances whose helper was launched and has not exited, a configuration
 * helper or a release helper: other admissions are closed meanwhile, except
 * reads and their own requests. */
export function pendingHandoffs(installation: ControlInstallation): ReadonlySet<string> {
  return new Set(
    listMaintenance(installation)
      .filter(
        ({ record }) =>
          record.state === "applying" &&
          ((record.handoff !== null &&
            record.steps.some(
              (step) => step.phase === "maintenance-handoff" && step.state === "attempted",
            )) ||
            (isReleaseMaintenance(record) && record.steps[0]?.state === "attempted")),
      )
      .map((file) => file.record.maintenanceId),
  );
}

function recordNames(installation: ControlInstallation): string[] {
  const state = installationState(installation);
  let directory: ReturnType<typeof state.privateRoot.directory>;
  try {
    directory = state.privateRoot.directory(NAMESPACE, false, true);
  } catch (error) {
    // No maintenance was ever admitted.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    return directory.list().filter((name) => /^[0-9a-f-]{36}\.json$/.test(name));
  } finally {
    directory.close();
  }
}

function listMaintenance(installation: ControlInstallation): MaintenanceFile[] {
  return recordNames(installation).map((name) => readMaintenance(installation, name.slice(0, -5)));
}

/** Whether the update's newest attempt is one the host CLI ran and its progress says it committed. */
function finishedByHost(release: ReleaseMaintenanceAdapters, updateId: string): boolean {
  const newest = release.attempts(updateId).at(-1);
  if (newest?.launchedBy !== "host-cli" || newest.mode === "apply") return false;
  const progress = release.readProgress(updateId);
  return progress?.attemptId === newest.attemptId && progress.outcome === "committed";
}

/** A maintenance's state and release, or whether its record is missing or cannot be read. */
export function readMaintenanceRelease(
  installation: ControlInstallation,
  maintenanceId: string,
):
  | { state: MaintenanceRecord["state"]; release: MaintenanceRecord["release"] }
  | "missing"
  | "unreadable" {
  try {
    const { record } = readMaintenance(installation, maintenanceId);
    return { state: record.state, release: record.release };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
}

/** The root leases of release maintenances: an attempt under one is that maintenance's to observe. */
export function releaseMaintenanceLeaseIds(installation: ControlInstallation): Set<string> {
  return new Set(
    listMaintenance(installation)
      .filter(({ record }) => isReleaseMaintenance(record))
      .map(({ record }) => record.leaseId),
  );
}

/**
 * Whether a release maintenance has not settled: from its preparation until
 * it settles, a restore test would compete with the update for disk. Records
 * that cannot be read count as such a maintenance.
 */
export function releaseMaintenanceUnsettled(installation: ControlInstallation): boolean {
  try {
    return listMaintenance(installation).some(
      ({ record }) => isReleaseMaintenance(record) && record.state !== "settled",
    );
  } catch {
    return true;
  }
}

/** Whether a new preparation would exceed the records the agent keeps. A record
 * goes with its preparation's control records once both are past retention. */
export function maintenanceCapacityReached(installation: ControlInstallation): boolean {
  return recordNames(installation).length >= MAX_RECORDS;
}

function writeMaintenance(
  installation: ControlInstallation,
  file: MaintenanceFile,
  exclusive = false,
) {
  writePrivateRecord(
    installationState(installation),
    NAMESPACE,
    fileName(file.record.maintenanceId),
    maintenanceFileSchema.parse(file),
    exclusive,
  );
}

/** Written by the helper only; undefined when the helper never wrote it. */
export function readHandoffProgress(
  installation: ControlInstallation,
  maintenanceId: string,
): HandoffProgress | undefined {
  try {
    const progress = handoffProgressSchema.parse(
      readPrivateRecord(installationState(installation), NAMESPACE, progressName(maintenanceId)),
    );
    if (progress.maintenanceId !== maintenanceId) throw Error("Handoff progress identity changed");
    return progress;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function writeHandoffProgress(installation: ControlInstallation, progress: HandoffProgress) {
  const value = handoffProgressSchema.parse(progress);
  writePrivateRecord(
    installationState(installation),
    NAMESPACE,
    progressName(value.maintenanceId),
    value,
  );
}

/**
 * The new record of an admitted preparation, before any child is recorded.
 * The containers are recorded by what identifies them: Docker's health, start
 * time and restart count of a container are observations of the moment, which
 * the record's versioned schema does not hold.
 */
export function createMaintenance(
  installation: ControlInstallation,
  input: Omit<MaintenanceFile, "version" | "record" | "originalContainers"> & {
    originalContainers: readonly Pick<
      OwnedServiceSnapshot,
      "serviceId" | "containerId" | "state" | "provenance"
    >[];
    apiJobId: string;
    leaseId: string;
    now: Date;
  },
): MaintenanceFile {
  const { plan } = input;
  const { kind: _kind, ...binding } = plan.operation;
  const file = maintenanceFileSchema.parse({
    version: 1,
    plan,
    originalContainers: input.originalContainers.map(
      ({ serviceId, containerId, state, provenance }) => ({
        serviceId,
        containerId,
        state,
        provenance,
      }),
    ),
    record: {
      version: 1,
      maintenanceId: plan.operation.maintenanceId,
      prepare: plan.prepare,
      apiJobId: input.apiJobId,
      leaseId: input.leaseId,
      binding,
      serviceIds: plan.serviceIds,
      steps: plan.steps.map((step) => ({
        phase: step.phase,
        ordinal: step.ordinal,
        operation: step.operation,
        operationKey: step.operationKey,
        serviceIds: step.serviceIds,
        prerequisites: step.prerequisites,
        state: "pending",
      })),
      fence: null,
      handoff: null,
      release: null,
      state: "preparing",
      generation: "not_started",
      appliedRevisionId: null,
      followUp: "not_started",
      fenceOutcome: null,
      settlementRefusedAt: null,
      cancelRequestedAt: null,
      sequence: 0,
      updatedAt: input.now.toISOString(),
      settledAt: null,
    },
  });
  writeMaintenance(installation, file, true);
  return file;
}

/** The helper's outcome once its container exited; "running" while it runs. */
export async function readHandoffOutcome(
  installation: ControlInstallation,
  adapters: Pick<MaintenanceAdapters, "findHelper" | "removeHelper" | "helperAdopted">,
  record: MaintenanceRecord,
): Promise<MaintenanceStepOutcome | "running"> {
  if (!record.handoff) throw Error("Configuration handoff was not started");
  let container = await adapters.findHelper(record.handoff.handoffId);
  // A running helper still writes its progress: nothing is read, pruned or settled.
  if (container?.running) return "running";
  const adopted = adapters.helperAdopted(record);
  // An interrupted launch can leave a container Docker created and never
  // started; once removed it never runs, so the launch counts as not made.
  if (container?.created && !adopted) {
    await adapters.removeHelper(container.id);
    container = null;
  }
  const progress = readHandoffProgress(installation, record.maintenanceId);
  // A helper adopts its lease child before anything else: without that, a
  // container or progress, it never started.
  if (!container && !progress && !adopted) return "failed_without_effect";
  if (
    progress &&
    (progress.handoffId !== record.handoff.handoffId ||
      progress.maintenanceId !== record.maintenanceId)
  )
    return "unknown";
  if (
    container?.exitCode === 0 &&
    progress?.phase === "applied" &&
    progress.targets.every((target) => target.phase === "verified")
  )
    return "committed";
  // A cancelled helper stopped between targets; a failed one that replaced
  // nothing left every target as it was.
  if (
    progress &&
    ((progress.phase === "cancelled" &&
      progress.targets.every((target) => target.phase !== "recreate_attempted")) ||
      (progress.phase === "failed" &&
        progress.targets.every((target) => target.phase === "pending")))
  )
    return "contained";
  return "unknown";
}

const locks = new Map<string, Promise<unknown>>();
/** Serialises read, transition and write per maintenance id within the agent. */
async function withRecord<T>(maintenanceId: string, work: () => Promise<T> | T): Promise<T> {
  const previous = locks.get(maintenanceId) ?? Promise.resolve();
  const run = previous.then(work, work);
  const tail = run.catch(() => undefined);
  locks.set(maintenanceId, tail);
  try {
    return await run;
  } finally {
    if (locks.get(maintenanceId) === tail) locks.delete(maintenanceId);
  }
}

/** Awaits `promise` until it settles or `signal` aborts; aborting does not
 * cancel `promise` and leaves no listener behind. */
function waitWithSignal(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export class ConfigurationMaintenance {
  /** Maintenances whose helper launch runs in this process: not observed meanwhile. */
  private readonly launching = new Set<string>();
  private readonly observing = new Map<string, Promise<MaintenanceStepOutcome | "running">>();
  private readonly observingRelease = new Map<string, Promise<void>>();
  private readonly settling = new Map<string, Promise<void>>();
  /** Release settlements the agent's check re-drives, one at a time per maintenance. */
  private readonly redriving = new Map<string, Promise<void>>();
  private ticking: Promise<void> | undefined;
  /** The observation of the attempts the agent launched under finish and revert roots. */
  private observingAgentAttempts: Promise<void> | undefined;

  /** Settled release maintenances whose exited helper containers were removed. */
  private readonly helpersRemoved = new Set<string>();

  /**
   * @param lifetime Aborts when the agent stops. A release helper's
   * observation, its resolve launch and the data links run under it rather
   * than under the signal of whichever request or check started them, which
   * only stops waiting for them.
   */
  constructor(
    private readonly installation: ControlInstallation,
    private readonly adapters: MaintenanceAdapters,
    private readonly lifetime: AbortSignal = new AbortController().signal,
  ) {}

  read(maintenanceId: string): MaintenanceFile {
    return readMaintenance(this.installation, maintenanceId);
  }

  /** The agent's lifetime, bounded by the maintenance's deadline: what a helper launch waits under. */
  private launchSignal(file: MaintenanceFile): AbortSignal {
    return AbortSignal.any([
      this.lifetime,
      AbortSignal.timeout(
        Math.max(0, file.plan.prepare.deadlineAt - this.adapters.now().getTime()),
      ),
    ]);
  }

  /** Applies one event and writes the new record; nothing is written when it is refused. */
  private async change(
    maintenanceId: string,
    event: MaintenanceEvent,
  ): Promise<{ file: MaintenanceFile; effects: MaintenanceEffect[] }> {
    return withRecord(maintenanceId, () => {
      const file = this.read(maintenanceId);
      const next = transitionMaintenance(file.record, event, this.adapters.now());
      const updated = next.changed ? { ...file, record: next.record } : file;
      if (next.changed) writeMaintenance(this.installation, updated);
      return { file: updated, effects: next.effects };
    });
  }

  /** Runs the effects in order; each follows the write that recorded it. */
  private async run(
    maintenanceId: string,
    effects: MaintenanceEffect[],
    signal: AbortSignal,
    emitLog: (stream: "stdout" | "stderr", message: string) => void = () => {},
    outcome: { value?: MaintenanceApplyOutcome["outcome"]; generation?: unknown } = {},
  ): Promise<typeof outcome> {
    const queue = [...effects];
    for (let effect = queue.shift(); effect !== undefined; effect = queue.shift()) {
      const file = this.read(maintenanceId);
      switch (effect.type) {
        case "start_step":
          try {
            queue.unshift(
              ...(await this.change(maintenanceId, { type: "step_start", ordinal: effect.ordinal }))
                .effects,
            );
          } catch (error) {
            // A cancel recorded since the last step ended: no step starts.
            if (!(error instanceof MaintenanceTransitionRefused)) throw error;
          }
          break;
        case "dispatch_step": {
          const step = file.record.steps[effect.ordinal];
          if (!step)
            throw Error(`Configuration maintenance step ${effect.ordinal} is not recorded`);
          if (step.phase === "release-handoff") {
            queue.unshift(...(await this.launchRelease(maintenanceId, file, signal)));
            break;
          }
          if (step.phase === "maintenance-handoff") {
            this.launching.add(maintenanceId);
            try {
              let launched: { containerId: string | null };
              try {
                launched = await this.adapters.launchHelper(file, signal);
              } catch {
                // The attempt is recorded; its outcome is read from the container.
                launched = { containerId: null };
              }
              queue.unshift(
                ...(
                  await this.change(maintenanceId, {
                    type: "handoff_launched",
                    containerId: launched.containerId,
                  })
                ).effects,
              );
            } finally {
              this.launching.delete(maintenanceId);
            }
            break;
          }
          let result: MaintenanceStepResult;
          try {
            result = await this.adapters.runStep(file, effect.ordinal, signal, emitLog);
          } catch {
            result = { outcome: "unknown" };
          }
          if (step.phase === "configuration-commit") outcome.generation = result.result;
          let terminal: Awaited<ReturnType<typeof this.change>>;
          try {
            terminal = await this.change(maintenanceId, {
              type: "step_terminal",
              ordinal: effect.ordinal,
              outcome: result.outcome,
              ...(result.appliedRevisionId ? { appliedRevisionId: result.appliedRevisionId } : {}),
            });
          } catch (error) {
            // The step ran, but its result does not fit the record (another
            // revision committed): its outcome is unknown.
            if (!(error instanceof MaintenanceTransitionRefused)) throw error;
            result = { outcome: "unknown" };
            terminal = await this.change(maintenanceId, {
              type: "step_terminal",
              ordinal: effect.ordinal,
              outcome: "unknown",
            });
          }
          queue.unshift(...terminal.effects);
          if (result.outcome === "unknown") outcome.value = "unknown";
          break;
        }
        case "apply_succeeded":
          outcome.value = effect.handoff === "running" ? "running" : "committed";
          break;
        case "apply_failed":
          outcome.value = effect.outcome === "unknown" ? "unknown" : "contained";
          break;
        case "settle_fence":
          await this.settleFenceSingleFlight(maintenanceId, file, effect.outcome, signal);
          break;
        case "release_lease":
          await this.finish(file);
          break;
        case "cancel_lease":
          await this.adapters.cancelLease(file);
          break;
        case "watch_helper":
          await this.observeHelper(maintenanceId);
          break;
        case "watch_release_helper":
          await this.observeRelease(maintenanceId, signal);
          break;
        case "apply_release_hardlinks": {
          let result: "unchanged" | "applied" | "failed";
          try {
            // Under the agent's lifetime: a caller's signal ending is no reason to fail them.
            result = await this.releaseAdapters().applyHardlinks(
              file,
              effect.revisionId,
              this.lifetime,
            );
          } catch (error) {
            // Nothing is recorded when the agent stops, or while data-manager
            // is busy before the maintenance's deadline: the record stays
            // settling and the agent's check applies them again.
            if (this.lifetime.aborted) throw error;
            if (
              error instanceof ReleaseLinksDeferred &&
              this.adapters.now().getTime() < file.plan.prepare.deadlineAt
            ) {
              console.warn("Release data links are applied again later", maintenanceId, error);
              return outcome;
            }
            console.warn("Release data links could not be applied", maintenanceId, error);
            result = "failed";
          }
          queue.unshift(
            ...(await this.change(maintenanceId, { type: "release_hardlinks", result })).effects,
          );
          break;
        }
        case "reopen_admissions":
        case "prepare_fence":
          break;
      }
    }
    return outcome;
  }

  /** Runs the fence preparation of a record admitted as preparing. */
  async prepare(maintenanceId: string, signal: AbortSignal): Promise<MaintenanceRecord> {
    const file = this.read(maintenanceId);
    if (file.record.state !== "preparing") throw new MaintenanceTransitionRefused("conflict");
    let event: MaintenanceEvent;
    try {
      event = { type: "fence_prepared", fence: await this.adapters.prepareFence(file, signal) };
    } catch (error) {
      event =
        error instanceof MaintenanceFenceRefused
          ? { type: "fence_not_prepared" }
          : { type: "fence_unknown" };
    }
    const next = await this.change(maintenanceId, event);
    await this.run(maintenanceId, next.effects, signal);
    return this.read(maintenanceId).record;
  }

  /** Runs every step of a prepared maintenance, or continues an applying one. */
  async applySteps(
    maintenanceId: string,
    apiJobId: string,
    signal: AbortSignal,
    emitLog?: (stream: "stdout" | "stderr", message: string) => void,
  ): Promise<MaintenanceApplyOutcome> {
    const next = await this.change(maintenanceId, { type: "apply", apiJobId });
    const result = await this.run(maintenanceId, next.effects, signal, emitLog);
    const record = this.read(maintenanceId).record;
    return {
      outcome:
        result.value ??
        (record.state === "recovery_required"
          ? "unknown"
          : (record.handoff || isReleaseMaintenance(record)) && !record.steps.at(-1)?.outcome
            ? "running"
            : record.followUp === "complete"
              ? "committed"
              : "contained"),
      record,
      generation: result.generation ?? null,
    };
  }

  /** Settles the fence one at a time per maintenance; concurrent callers wait on
   * it. The first caller's signal governs the shared request; if it aborts, the
   * record remains settling and the next check retries it. */
  private settleFenceSingleFlight(
    maintenanceId: string,
    file: MaintenanceFile,
    outcome: MaintenanceFenceOutcome,
    signal: AbortSignal,
  ): Promise<void> {
    const running = this.settling.get(maintenanceId);
    if (running) return waitWithSignal(running, signal);
    if (this.read(maintenanceId).record.state !== "settling") return Promise.resolve();
    const settlement = this.settleFenceOnce(maintenanceId, file, outcome, signal).finally(() => {
      this.settling.delete(maintenanceId);
    });
    this.settling.set(maintenanceId, settlement);
    return settlement;
  }

  private async settleFenceOnce(
    maintenanceId: string,
    file: MaintenanceFile,
    outcome: MaintenanceFenceOutcome,
    signal: AbortSignal,
  ): Promise<void> {
    let fence: DataConfigurationFenceReceipt;
    try {
      fence = await this.adapters.settleFence(file, outcome, signal);
    } catch (error) {
      console.warn("Configuration fence settlement failed", maintenanceId, error);
      // A settlement refused for good is not sent again: the maintenance
      // waits for `openmapx control resolve`.
      if (error instanceof MaintenanceSettlementRefused)
        await this.change(maintenanceId, { type: "settlement_refused" });
      // Otherwise the record stays settling with its outcome fixed; the
      // agent's own check sends the same idempotent settlement again.
      return;
    }
    const settled = await this.change(maintenanceId, { type: "fence_settled", fence });
    await this.run(maintenanceId, settled.effects, signal);
    await this.recordConvergedLinks(maintenanceId);
  }

  /**
   * Records, on each settled update maintenance that still owes its data links
   * (`releaseLinksOwed`), the links this configuration maintenance applied once
   * it settled with its generation committed, as a converge does: its links
   * step applies the whole current link plan. Without a links step the plan is
   * empty: as for every generation, an empty plan is never sent to data-manager
   * and prunes nothing, so `unchanged` is recorded. Only an update maintenance
   * that settled before this one is recorded on, so a settlement repeated
   * after a restart never answers for a later update. A record that cannot be
   * read keeps them owed.
   */
  private async recordConvergedLinks(maintenanceId: string): Promise<void> {
    const { record } = this.read(maintenanceId);
    const release = this.adapters.release;
    const settledAt = record.settledAt;
    if (
      !release ||
      isReleaseMaintenance(record) ||
      record.state !== "settled" ||
      record.generation !== "committed" ||
      settledAt === null
    )
      return;
    const step = record.steps.find((value) => value.phase === "maintenance-hardlinks");
    const result = !step
      ? "unchanged"
      : step.state === "terminal" && step.outcome === "committed"
        ? "applied"
        : "failed";
    let owed: MaintenanceFile[];
    try {
      owed = listMaintenance(this.installation);
    } catch (error) {
      console.warn("Maintenance records cannot be read; owed data links stay owed", error);
      return;
    }
    for (const file of owed) {
      const updateId = file.record.release?.updateId;
      if (
        !updateId ||
        file.record.settledAt === null ||
        Date.parse(file.record.settledAt) > Date.parse(settledAt)
      )
        continue;
      try {
        if (!releaseLinksOwed(file.record, finishedByHost(release, updateId))) continue;
        await this.change(file.record.maintenanceId, { type: "converge_hardlinks", result });
      } catch (error) {
        console.warn("Owed data links could not be recorded", file.record.maintenanceId, error);
      }
    }
  }

  /** Releases the lease of a settled record. A failure leaves the lease for the
   * agent's own check, which releases it later: the record already settled. */
  private async finish(file: MaintenanceFile): Promise<void> {
    try {
      await this.adapters.releaseLease(file);
    } catch (error) {
      console.warn("Configuration maintenance release failed", file.record.maintenanceId, error);
    }
  }

  /** `settle{complete}` or `settle{abandon}`; repeated, it repeats the fence
   * settlement, or the release of a settled record's lease. The result may be
   * settling while data-manager does not answer; the agent finishes it itself.
   * Abandoning once a step started cancels the maintenance instead: the step in
   * flight ends, no further step starts, and `complete` settles it afterwards. */
  async settle(
    maintenanceId: string,
    outcome: "complete" | "abandon",
    signal: AbortSignal,
  ): Promise<MaintenanceRecord> {
    const file = this.read(maintenanceId);
    const current = file.record;
    if (current.state === "settled") {
      const running = this.settling.get(maintenanceId);
      if (running) await waitWithSignal(running, signal);
      else {
        // The agent may have stopped between the settlement and recording the
        // links it applied; recording is idempotent.
        await this.recordConvergedLinks(maintenanceId);
        await this.finish(file);
      }
      return current;
    }
    if (current.handoff && current.state === "applying") await this.observeHelper(maintenanceId);
    else if (isReleaseMaintenance(current) && current.state === "applying")
      await this.observeRelease(maintenanceId, signal);
    const observed = this.read(maintenanceId).record;
    if (
      outcome === "abandon" &&
      observed.state === "applying" &&
      observed.steps.some((step) => step.state !== "pending")
    )
      return this.cancel(maintenanceId, signal);
    const next = await this.change(maintenanceId, {
      type:
        outcome === "abandon" && this.read(maintenanceId).record.state !== "settling"
          ? "abandon"
          : "settle_complete",
    });
    if (next.effects.length > 0) await this.run(maintenanceId, next.effects, signal);
    else {
      const running = this.settling.get(maintenanceId);
      if (running) await waitWithSignal(running, signal);
    }
    return this.read(maintenanceId).record;
  }

  async cancel(maintenanceId: string, signal: AbortSignal): Promise<MaintenanceRecord> {
    const next = await this.change(maintenanceId, { type: "cancel" });
    await this.run(maintenanceId, next.effects, signal);
    return this.read(maintenanceId).record;
  }

  /** The record as the API sees it, after recording a helper that exited. */
  async inspect(maintenanceId: string): Promise<MaintenanceRecord> {
    const current = this.read(maintenanceId).record;
    if (current.state === "applying" && current.handoff) await this.observeHelper(maintenanceId);
    return this.read(maintenanceId).record;
  }

  /** Records the helper's outcome once its container exited, then removes the
   * container. One observation per maintenance runs at a time. */
  async observeHelper(maintenanceId: string): Promise<MaintenanceStepOutcome | "running"> {
    if (this.launching.has(maintenanceId)) return "running";
    const running = this.observing.get(maintenanceId);
    if (running) return running;
    const observation = this.observeOnce(maintenanceId).finally(() =>
      this.observing.delete(maintenanceId),
    );
    this.observing.set(maintenanceId, observation);
    return observation;
  }

  private async observeOnce(maintenanceId: string): Promise<MaintenanceStepOutcome | "running"> {
    const file = this.read(maintenanceId);
    const { record } = file;
    const step = record.steps.find((value) => value.phase === "maintenance-handoff");
    if (!step || step.state !== "attempted" || !record.handoff) return step?.outcome ?? "running";
    const outcome = await readHandoffOutcome(this.installation, this.adapters, record);
    if (outcome === "running") return outcome;
    // The lease children settle before the record names the outcome: a restart
    // in between reads the same outcome again and settles what is left.
    await this.adapters.settleHandoff(file, outcome);
    await this.change(maintenanceId, { type: "helper_exited", outcome });
    try {
      const container = await this.adapters.findHelper(record.handoff.handoffId);
      if (container && !container.running) await this.adapters.removeHelper(container.id);
    } catch (error) {
      console.warn("Configuration helper container removal failed", maintenanceId, error);
    }
    return outcome;
  }

  private releaseAdapters(): ReleaseMaintenanceAdapters {
    const release = this.adapters.release;
    if (!release) throw Error("Release maintenance is not available");
    return release;
  }

  private cancelRequested(maintenanceId: string): boolean {
    return this.read(maintenanceId).record.cancelRequestedAt !== null;
  }

  /** Launches the update's first attempt once the step is attempted. A launch
   * that wrote nothing fails the step without effect; one that wrote its
   * attempt and started no helper ends the update `contained`. */
  private async launchRelease(
    maintenanceId: string,
    file: MaintenanceFile,
    signal: AbortSignal,
  ): Promise<MaintenanceEffect[]> {
    const release = this.releaseAdapters();
    this.launching.add(maintenanceId);
    try {
      let launched: LaunchedReleaseAttempt;
      try {
        launched = await release.launch(file, {
          mode: "apply",
          cancelled: () => this.cancelRequested(maintenanceId),
          signal,
        });
      } catch (error) {
        if (error instanceof ReleaseAttemptNotStarted) {
          const recorded = await this.change(maintenanceId, {
            type: "release_launched",
            ...error.attempt,
            containerId: null,
          });
          release.writeLauncherOutcome({
            updateId: error.attempt.updateId,
            attemptId: error.attempt.attemptId,
            outcome: "contained",
            message:
              refusalMessage(error.cause) ??
              "The release helper could not be started; nothing was changed",
          });
          const attempt = release
            .attempts(error.attempt.updateId)
            .find((value) => value.attemptId === error.attempt.attemptId);
          const progress = release.readProgress(error.attempt.updateId);
          if (!attempt || !progress) throw Error("The release attempt's outcome is not recorded");
          return [
            ...recorded.effects,
            ...(await this.concludeRelease(maintenanceId, attempt, progress)),
          ];
        }
        console.warn("Release helper launch refused", maintenanceId, error);
        // An update record written without its attempt is launched again by
        // the agent's check; otherwise nothing of the update was written.
        if (release.findUpdate(file) !== null) return [];
        const refusal = refusalMessage(error);
        return (
          await this.change(maintenanceId, {
            type: "step_terminal",
            ordinal: 0,
            outcome: "failed_without_effect",
            ...(refusal ? { refusal } : {}),
          })
        ).effects;
      }
      return (await this.change(maintenanceId, { type: "release_launched", ...launched })).effects;
    } finally {
      this.launching.delete(maintenanceId);
    }
  }

  /** The revision an attempt of the update committed under its own derived
   * id, while it is current: a commit no progress recorded. */
  private detectedCommit(updateId: string, currentRevisionId: string | null): string | null {
    if (currentRevisionId === null) return null;
    return this.releaseAdapters()
      .attempts(updateId)
      .some((attempt) => releaseCommitRevisionId(updateId, attempt.attemptId) === currentRevisionId)
      ? currentRevisionId
      : null;
  }

  /** Records the outcome of the update's newest attempt: its lease children
   * settle first, so a restart in between reads the same outcome again and
   * settles what is left; then the record settles and the container goes. */
  private async concludeRelease(
    maintenanceId: string,
    attempt: ReleaseAttemptRecord,
    progress: ReleaseProgress,
  ): Promise<MaintenanceEffect[]> {
    const release = this.releaseAdapters();
    const outcome = progress.outcome;
    if (outcome === null) throw Error("The release attempt has no outcome");
    await release.settleChildren(this.read(maintenanceId), attempt, outcome, { step: true });
    const currentRevisionId = release.currentRevisionId();
    const exited = (value: ReleaseOutcome, committedRevisionId: string | null) =>
      this.change(maintenanceId, {
        type: "release_exited",
        outcome: value,
        committedRevisionId,
        failedService: progress.failedService,
        message: progress.message,
        currentRevisionId,
      });
    let recorded: Awaited<ReturnType<typeof exited>>;
    try {
      recorded = await exited(
        outcome,
        progress.committedRevisionId ??
          (outcome === "unknown" ? this.detectedCommit(attempt.updateId, currentRevisionId) : null),
      );
    } catch (error) {
      // An applied outcome without the revision it committed is not one the
      // record can hold: what the update did is unknown.
      if (!(error instanceof MaintenanceTransitionRefused)) throw error;
      recorded = await exited("unknown", this.detectedCommit(attempt.updateId, currentRevisionId));
    }
    try {
      await release.remove(attempt.attemptId);
    } catch (error) {
      console.warn("Release helper container removal failed", maintenanceId, error);
    }
    return recorded.effects;
  }

  /** An attempt that exited, or vanished, without an outcome of its own: one
   * `resolve` attempt continues it; after that, or when none may start, the
   * update's outcome is unknown. */
  private async releaseWithoutOutcome(
    maintenanceId: string,
    attempt: ReleaseAttemptRecord,
    signal: AbortSignal,
  ): Promise<MaintenanceEffect[]> {
    const release = this.releaseAdapters();
    const file = this.read(maintenanceId);
    const launched = file.record.release;
    if (!launched) throw Error("The release maintenance names no update");
    await release.settleChildren(file, attempt, "unknown", { step: false });
    try {
      await release.remove(attempt.attemptId);
    } catch (error) {
      console.warn("Release helper container removal failed", maintenanceId, error);
    }
    const unknown = (target: ReleaseAttemptRecord, message: string) => {
      release.writeLauncherOutcome({
        updateId: launched.updateId,
        attemptId: target.attemptId,
        outcome: "unknown",
        message,
      });
      const progress = release.readProgress(launched.updateId);
      if (!progress) throw Error("The release attempt's outcome is not recorded");
      return this.concludeRelease(maintenanceId, target, progress);
    };
    if (launched.resolveAttempts === 0 && file.record.cancelRequestedAt === null) {
      this.launching.add(maintenanceId);
      try {
        const resolved = await release.launch(file, {
          mode: "resolve",
          cancelled: () => this.cancelRequested(maintenanceId),
          signal,
        });
        return (
          await this.change(maintenanceId, {
            type: "release_resolve_launched",
            attemptId: resolved.attemptId,
            attemptNumber: resolved.attemptNumber,
            containerId: resolved.containerId,
          })
        ).effects;
      } catch (error) {
        // The agent stops: nothing is final; the restarted agent observes the
        // update again.
        if (this.lifetime.aborted) throw error;
        if (error instanceof ReleaseAttemptNotStarted) {
          await this.change(maintenanceId, {
            type: "release_resolve_launched",
            attemptId: error.attempt.attemptId,
            attemptNumber: error.attempt.attemptNumber,
            containerId: null,
          });
          const resolve = release
            .attempts(launched.updateId)
            .find((value) => value.attemptId === error.attempt.attemptId);
          if (!resolve) throw Error("The resolve attempt is not recorded");
          return unknown(resolve, "The resolve attempt's helper could not be started");
        }
        console.warn("No resolve attempt of the release update may start", maintenanceId, error);
      } finally {
        this.launching.delete(maintenanceId);
      }
    }
    this.lifetime.throwIfAborted();
    return unknown(attempt, "The release helper exited without an outcome");
  }

  /** Observes the release helper of an applying release maintenance and
   * records its outcome; one observation per maintenance runs at a time. It
   * runs under the agent's lifetime: `signal` only ends the caller's wait. */
  observeRelease(maintenanceId: string, signal: AbortSignal): Promise<void> {
    let observation = this.observingRelease.get(maintenanceId);
    if (!observation) {
      // A launch an apply runs is not observed meanwhile.
      if (this.launching.has(maintenanceId)) return Promise.resolve();
      observation = this.observeReleaseOnce(maintenanceId).finally(() =>
        this.observingRelease.delete(maintenanceId),
      );
      // A failure reaches the callers still waiting; one nobody awaits is retried later.
      observation.catch(() => undefined);
      this.observingRelease.set(maintenanceId, observation);
    }
    return waitWithSignal(observation, signal);
  }

  private async observeReleaseOnce(maintenanceId: string): Promise<void> {
    const signal = this.lifetime;
    const release = this.releaseAdapters();
    let file = this.read(maintenanceId);
    if (
      !isReleaseMaintenance(file.record) ||
      file.record.state !== "applying" ||
      file.record.steps[0]?.state !== "attempted"
    )
      return;
    if (!file.record.release) {
      // The launch did not record what it wrote before the agent stopped.
      const updateId = release.findUpdate(file);
      if (updateId === null) {
        // Nothing of the update was written, so no helper ran.
        const failed = await this.change(maintenanceId, {
          type: "step_terminal",
          ordinal: 0,
          outcome: "failed_without_effect",
        });
        await this.run(maintenanceId, failed.effects, signal);
        return;
      }
      const first = release.attempts(updateId)[0];
      if (!first) {
        // The update was written and its first attempt was not, so no helper
        // ran: that attempt is launched now for the same update.
        await this.run(
          maintenanceId,
          await this.launchRelease(maintenanceId, file, this.launchSignal(file)),
          signal,
        );
        return;
      }
      await this.change(maintenanceId, {
        type: "release_launched",
        updateId,
        attemptId: first.attemptId,
        attemptNumber: 1,
        containerId: null,
      });
      file = this.read(maintenanceId);
    }
    const launched = file.record.release;
    if (!launched || launched.outcome !== null) return;
    const attempts = release.attempts(launched.updateId);
    const attempt = attempts.at(-1);
    if (!attempt) throw Error("The release update has no attempt");
    if (attempt.attemptId !== launched.attemptId) {
      // A resolve attempt written before the agent stopped and not yet recorded.
      if (attempt.mode !== "resolve" || launched.resolveAttempts !== 0)
        throw Error("The release update's newest attempt is not this maintenance's");
      await this.change(maintenanceId, {
        type: "release_resolve_launched",
        attemptId: attempt.attemptId,
        attemptNumber: attempts.length,
        containerId: null,
      });
      file = this.read(maintenanceId);
    }
    let observation = await release.observe(file, launched.updateId, attempt);
    if (observation.state === "overdue") {
      await release.stop(attempt.attemptId);
      observation = await release.observe(file, launched.updateId, attempt);
    }
    if (observation.state === "running" || observation.state === "overdue") return;
    const effects =
      observation.state === "exited"
        ? await this.concludeRelease(maintenanceId, attempt, observation.progress)
        : await this.releaseWithoutOutcome(maintenanceId, attempt, this.launchSignal(file));
    await this.run(maintenanceId, effects, signal);
  }

  /** Re-issues what a settling release maintenance still owes: the fence
   * settlement, then the committed generation's data links. */
  private redriveRelease(maintenanceId: string, signal: AbortSignal): Promise<void> {
    let work = this.redriving.get(maintenanceId);
    if (!work) {
      // Under the agent's lifetime; `signal` only ends the caller's wait.
      work = (async () => {
        const next = await this.change(maintenanceId, { type: "startup", fenceDelegated: true });
        await this.run(maintenanceId, next.effects, this.lifetime);
      })().finally(() => this.redriving.delete(maintenanceId));
      work.catch(() => undefined);
      this.redriving.set(maintenanceId, work);
    }
    return waitWithSignal(work, signal);
  }

  /** Startup: a preparation without a delegated fence settles; an attempted step
   * other than the handoff needs recovery; a handoff is observed. Then the
   * agent's own check runs, including every settled record's release. */
  async recover(signal: AbortSignal): Promise<void> {
    for (const file of listMaintenance(this.installation)) {
      if (file.record.state === "settled") continue;
      const next = await this.change(file.record.maintenanceId, {
        type: "startup",
        fenceDelegated: await this.adapters.fenceDelegated(file),
      });
      await this.run(file.record.maintenanceId, next.effects, signal).catch(() => undefined);
    }
    await this.tick(signal, true);
  }

  /** The agent's own check, on a timer and after startup, of what no request
   * drives any more: a helper that exited, a settlement data-manager did not
   * answer, a lease a settled record still holds, and a maintenance with no
   * step attempted whose deadline passed. One check runs at a time. */
  tick(signal: AbortSignal, everySettled = false): Promise<void> {
    this.ticking ??= this.check(signal, everySettled).finally(() => {
      this.ticking = undefined;
    });
    return this.ticking;
  }

  private async check(signal: AbortSignal, everySettled: boolean): Promise<void> {
    let files: MaintenanceFile[];
    try {
      files = listMaintenance(this.installation);
    } catch (error) {
      // A record the agent cannot read stops this check of the maintenances,
      // not the agent. Finish and revert roots are still observed as far as
      // they can be read: the observer leaves every attempt alone while it
      // cannot tell whether a maintenance owns it.
      console.warn("Configuration maintenance records are unreadable", error);
      await this.observeAgentAttempts(signal).catch((observation: unknown) =>
        console.warn("Release attempt observation failed", observation),
      );
      return;
    }
    for (const file of files) {
      const { record } = file;
      const maintenanceId = record.maintenanceId;
      if (this.settling.has(maintenanceId) || this.redriving.has(maintenanceId)) continue;
      try {
        if (record.state === "applying" && record.handoff) await this.observeHelper(maintenanceId);
        else if (
          isReleaseMaintenance(record) &&
          record.state === "applying" &&
          record.steps[0]?.state === "attempted"
        )
          await this.observeRelease(maintenanceId, signal);
        // A release maintenance settles itself: a settlement data-manager did
        // not answer, or data links a restart interrupted, are issued again.
        else if (isReleaseMaintenance(record) && record.state === "settling")
          await this.redriveRelease(maintenanceId, signal);
        else if (
          record.state === "settling" ||
          (record.state === "settled" && (everySettled || this.adapters.leaseHeld(file)))
        )
          await this.settle(maintenanceId, "complete", signal);
        else if (record.state === "prepared" || record.state === "applying") {
          const next = await this.change(maintenanceId, { type: "deadline_passed" });
          await this.run(maintenanceId, next.effects, signal);
        }
      } catch (error) {
        console.warn("Configuration maintenance check failed", maintenanceId, error);
      }
      if (
        isReleaseMaintenance(record) &&
        (record.state === "settling" || record.state === "settled")
      )
        await this.removeReleaseHelpers(maintenanceId).catch((error: unknown) =>
          console.warn("Release helper container removal failed", maintenanceId, error),
        );
    }
    await this.observeAgentAttempts(signal).catch((error: unknown) =>
      console.warn("Release attempt observation failed", error),
    );
  }

  /** Observes the attempts the agent launched under finish and revert roots,
   * one observation at a time. It runs under the agent's lifetime: `signal`
   * only ends the caller's wait. */
  private observeAgentAttempts(signal: AbortSignal): Promise<void> {
    const observe = this.adapters.release?.observeAgentAttempts;
    if (!observe) return Promise.resolve();
    if (!this.observingAgentAttempts) {
      const observation = observe(this.lifetime).finally(() => {
        this.observingAgentAttempts = undefined;
      });
      observation.catch(() => undefined);
      this.observingAgentAttempts = observation;
    }
    return waitWithSignal(this.observingAgentAttempts, signal);
  }

  /** Records on a settled release maintenance the data links a later finish of its update applied. */
  async recordFinishLinks(
    maintenanceId: string,
    result: "unchanged" | "applied" | "failed",
  ): Promise<void> {
    await this.change(maintenanceId, { type: "release_finish_hardlinks", result });
  }

  /** Removes the exited helper containers of the maintenance's attempts once
   * their outcome is recorded, which a stop right after recording it left
   * behind. Each settled maintenance is cleaned once per agent process. */
  private async removeReleaseHelpers(maintenanceId: string): Promise<void> {
    if (this.helpersRemoved.has(maintenanceId)) return;
    const { record } = this.read(maintenanceId);
    if (record.state !== "settling" && record.state !== "settled") return;
    const release = this.releaseAdapters();
    if (record.release)
      for (const attempt of release.attempts(record.release.updateId))
        if (attempt.leaseId === record.leaseId) await release.remove(attempt.attemptId);
    if (record.state === "settled") this.helpersRemoved.add(maintenanceId);
  }

  handoffPending(): ReadonlySet<string> {
    return pendingHandoffs(this.installation);
  }

  /** The result of a settle the agent's stop interrupted, once its record
   * settled: the settle has no effect of its own beyond the record's
   * transitions. A settle that failed by itself keeps its failure. */
  interruptedSettleResult(
    job: Pick<PersistedOpsJob, "operation" | "state" | "interrupted">,
  ): MaintenanceRecord | undefined {
    if (
      job.operation.kind !== "configurationMaintenance.settle" ||
      job.state !== "failed" ||
      !job.interrupted
    )
      return undefined;
    try {
      const { record } = this.read(job.operation.maintenanceId);
      // The job's result carries the fields this release knows.
      return record.state === "settled" ? toMaintenanceResult(record) : undefined;
    } catch {
      return undefined;
    }
  }
}
