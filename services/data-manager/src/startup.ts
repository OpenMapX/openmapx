import { type ControlInstallation, startControlPrune } from "@openmapx/core/build-artifacts";
import type { CronHandles } from "./cron.js";
import { resolveOperationsProfileFromEnv } from "./jobs/transitous/operations-profile.js";
import type { DataManagerReadiness } from "./readiness.js";

export const operationsPolicy = resolveOperationsProfileFromEnv(process.env, {
  allowEmptyRegional: true,
});

export interface RequiredStartupDependencies {
  readiness: DataManagerReadiness;
  /**
   * Refuses while a restore's replay marker is set: until the restore closed
   * the jobs its backup caught in progress, they would be adopted again.
   */
  assertNoPendingRestoreReplay: () => Promise<void>;
  /** Resolves once the API has applied the migrations this build expects. */
  waitForDatabaseSchema: () => Promise<void>;
  initializeOfflineStorage: () => Promise<void>;
  /** Reconciles the data executions a previous process left unsettled. */
  reconcileJobs: () => Promise<void>;
  setupCronSchedulers: () => CronHandles;
  controlInstallation?: ControlInstallation;
  onControlPruneError?: (error: unknown) => void;
  onControlPruneStarted?: (stop: () => Promise<void>) => void;
}

export interface RequiredStartupResult {
  cronHandles: CronHandles;
  stopControlPrune?: () => Promise<void>;
}

/**
 * Finds the jobs an earlier process left and opens the admission of new ones
 * only after that. A failed attempt, for example while the database restarts,
 * is repeated about every 10 seconds in the background, so that the rest of the
 * service starts meanwhile.
 */
export async function reconcileBeforeAdmission(
  steps: {
    reconcile: () => Promise<void>;
    openAdmission: () => Promise<void>;
    onError: (error: unknown) => void;
  },
  pause = 10_000,
): Promise<void> {
  try {
    await steps.reconcile();
    await steps.openAdmission();
  } catch (error) {
    steps.onError(error);
    setTimeout(() => void reconcileBeforeAdmission(steps, pause), pause).unref();
  }
}

/** Initialize every subsystem required by the advertised data-manager routes. */
export async function initializeRequiredSubsystems(
  dependencies: RequiredStartupDependencies,
): Promise<RequiredStartupResult> {
  let stopControlPrune: (() => Promise<void>) | undefined;
  try {
    dependencies.readiness.setPhase("database-schema");
    await dependencies.assertNoPendingRestoreReplay();
    await dependencies.waitForDatabaseSchema();

    dependencies.readiness.setPhase("offline-storage");
    await dependencies.initializeOfflineStorage();

    dependencies.readiness.setPhase("job-reconciliation");
    await dependencies.reconcileJobs();

    if (dependencies.controlInstallation) {
      const prune = startControlPrune(dependencies.controlInstallation, {
        onError:
          dependencies.onControlPruneError ??
          ((error) => console.warn("Control record prune failed", error)),
      });
      let stopRequested = false;
      stopControlPrune = async () => {
        stopRequested = true;
        await prune.stop();
      };
      dependencies.onControlPruneStarted?.(stopControlPrune);
      await prune.ready;
      // Shutdown during the initial prune ends startup before any scheduler.
      if (stopRequested) throw new DOMException("Data manager startup stopped", "AbortError");
    }

    dependencies.readiness.setPhase("cron-schedulers");
    const cronHandles = dependencies.setupCronSchedulers();

    return {
      cronHandles,
      ...(stopControlPrune ? { stopControlPrune } : {}),
    };
  } catch (error) {
    await stopControlPrune?.();
    dependencies.readiness.markFailed();
    throw error;
  }
}
