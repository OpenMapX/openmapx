import type { Sql } from "postgres";
import { processLogger } from "../process-logger";

export const PERIODIC_TASK_NAME_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const PERIODIC_TASK_MIN_INTERVAL_MS = 10_000;
export const PERIODIC_TASK_FIRST_TICK_MS = 30_000;
export const PERIODIC_TASK_CONNECT_TIMEOUT_MS = 10_000;
export const PERIODIC_TASK_LOCK_CLASS = 0x504552;

const PERIODIC_TASK_MAX_DEADLINE_MS = 3_600_000;

export interface PeriodicTask {
  name: string;
  intervalMs: number;
  run: (context: { signal: AbortSignal }) => Promise<void>;
}

export type PeriodicTickOutcome =
  | "ran"
  | "failed"
  | "locked"
  | "database-unavailable"
  | "deadline"
  | "stopped";

export interface PeriodicLockConnection {
  tryLock(name: string): Promise<boolean>;
  unlock(name: string): Promise<void>;
  release(): void;
}

export interface PeriodicTaskRunner {
  register(task: PeriodicTask): void;
  start(): void;
  stop(): void;
  tick(name: string): Promise<PeriodicTickOutcome>;
}

export interface PeriodicTaskLogger {
  warn(object: object, message: string): void;
  info(object: object, message: string): void;
}

export function periodicTaskDeadlineMs(intervalMs: number): number {
  return Math.min(10 * intervalMs, PERIODIC_TASK_MAX_DEADLINE_MS);
}

/**
 * Reserves one pooled PostgreSQL connection and guards each periodic task
 * with a session-level advisory lock keyed by `(0x504552, hashtext(name))`.
 */
export function postgresPeriodicLock(client: Sql): () => Promise<PeriodicLockConnection> {
  return async () => {
    const reserved = await client.reserve();
    let released = false;
    return {
      async tryLock(name: string): Promise<boolean> {
        const [row] = await reserved<Array<{ acquired: boolean }>>`
          select pg_try_advisory_lock(${PERIODIC_TASK_LOCK_CLASS}, hashtext(${name})) as acquired
        `;
        return row?.acquired === true;
      },
      async unlock(name: string): Promise<void> {
        await reserved`
          select pg_advisory_unlock(${PERIODIC_TASK_LOCK_CLASS}, hashtext(${name}))
        `;
      },
      release(): void {
        if (released) return;
        released = true;
        reserved.release();
      },
    };
  };
}

type TimedWaitResult<T> =
  | { status: "resolved"; value: T }
  | { status: "rejected" }
  | { status: "timeout" }
  | { status: "stopped" };

function awaitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
  onLateResolve: (value: T) => void,
  onLateReject?: () => void,
): Promise<TimedWaitResult<T>> {
  return new Promise<TimedWaitResult<T>>((resolve) => {
    let settled = false;
    const finish = (result: TimedWaitResult<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const onAbort = () => {
      finish({ status: "stopped" });
    };

    if (signal.aborted) {
      promise.then(onLateResolve, () => onLateReject?.());
      resolve({ status: "stopped" });
      return;
    }

    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      finish({ status: "timeout" });
    }, timeoutMs);
    timer.unref?.();

    promise.then(
      (value) => {
        if (settled) {
          onLateResolve(value);
          return;
        }
        finish({ status: "resolved", value });
      },
      () => {
        if (settled) {
          onLateReject?.();
          return;
        }
        finish({ status: "rejected" });
      },
    );
  });
}

type RunRaceResult =
  | { outcome: "ran" }
  | { outcome: "failed"; err: unknown }
  | { outcome: "deadline" }
  | { outcome: "stopped" };

export function createPeriodicTaskRunner(deps: {
  connect: () => Promise<PeriodicLockConnection>;
  log: PeriodicTaskLogger;
  firstTickMs?: number;
  connectTimeoutMs?: number;
}): PeriodicTaskRunner {
  const {
    connect,
    log,
    firstTickMs = PERIODIC_TASK_FIRST_TICK_MS,
    connectTimeoutMs = PERIODIC_TASK_CONNECT_TIMEOUT_MS,
  } = deps;

  const tasks = new Map<string, PeriodicTask>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const activeControllers = new Set<AbortController>();
  let started = false;
  let generation = 0;
  let databaseUnavailable = false;

  function noteDatabaseUnavailable(): void {
    if (!databaseUnavailable) {
      databaseUnavailable = true;
      log.warn({}, "Periodic tasks are skipped: the database is unreachable");
    }
  }

  function noteDatabaseReachable(): void {
    if (databaseUnavailable) {
      databaseUnavailable = false;
      log.info({}, "Periodic tasks run again: the database is reachable");
    }
  }

  function arm(task: PeriodicTask, delayMs: number, runGeneration: number): void {
    if (!started || runGeneration !== generation || !tasks.has(task.name)) return;
    const timer = setTimeout(() => {
      timers.delete(task.name);
      void tick(task.name)
        .catch((err: unknown) => {
          log.warn({ task: task.name, err }, `periodic task ${task.name} failed`);
        })
        .finally(() => {
          arm(task, task.intervalMs, runGeneration);
        });
    }, delayMs);
    timer.unref?.();
    timers.set(task.name, timer);
  }

  function register(task: PeriodicTask): void {
    if (started) {
      throw new Error(`Cannot register periodic task "${task.name}" after the runner has started`);
    }
    if (!PERIODIC_TASK_NAME_PATTERN.test(task.name)) {
      throw new Error(`Invalid periodic task name "${task.name}"`);
    }
    if (!Number.isFinite(task.intervalMs) || task.intervalMs < PERIODIC_TASK_MIN_INTERVAL_MS) {
      throw new Error(
        `Invalid periodic task interval ${task.intervalMs}ms for "${task.name}": minimum is ${PERIODIC_TASK_MIN_INTERVAL_MS}ms`,
      );
    }
    if (tasks.has(task.name)) {
      throw new Error(`Periodic task "${task.name}" is already registered`);
    }
    tasks.set(task.name, task);
  }

  function start(): void {
    if (started) return;
    started = true;
    generation += 1;
    const runGeneration = generation;
    for (const task of tasks.values()) {
      arm(task, firstTickMs, runGeneration);
    }
  }

  function stop(): void {
    started = false;
    generation += 1;
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    timers.clear();
    for (const controller of activeControllers) {
      controller.abort();
    }
    activeControllers.clear();
    tasks.clear();
  }

  async function tick(name: string): Promise<PeriodicTickOutcome> {
    const task = tasks.get(name);
    if (!task) {
      throw new Error(`Periodic task "${name}" is not registered`);
    }

    const controller = new AbortController();
    activeControllers.add(controller);

    try {
      let connectPromise: Promise<PeriodicLockConnection>;
      try {
        connectPromise = connect();
      } catch (err) {
        connectPromise = Promise.reject(err);
      }

      const connectionResult = await awaitWithTimeout(
        connectPromise,
        connectTimeoutMs,
        controller.signal,
        (lateConnection) => {
          lateConnection.release();
        },
      );

      if (connectionResult.status === "stopped") {
        return "stopped";
      }
      if (connectionResult.status !== "resolved") {
        noteDatabaseUnavailable();
        return "database-unavailable";
      }

      const connection = connectionResult.value;
      let tryLockPromise: Promise<boolean>;
      try {
        tryLockPromise = connection.tryLock(name);
      } catch (err) {
        tryLockPromise = Promise.reject(err);
      }

      const lockResult = await awaitWithTimeout(
        tryLockPromise,
        connectTimeoutMs,
        controller.signal,
        (acquired) => {
          if (acquired) {
            void connection
              .unlock(name)
              .catch(() => {})
              .finally(() => {
                connection.release();
              });
            return;
          }
          connection.release();
        },
        () => {
          connection.release();
        },
      );

      if (lockResult.status === "stopped") {
        return "stopped";
      }
      if (lockResult.status === "timeout") {
        noteDatabaseUnavailable();
        return "database-unavailable";
      }
      if (lockResult.status === "rejected") {
        connection.release();
        noteDatabaseUnavailable();
        return "database-unavailable";
      }

      noteDatabaseReachable();

      if (!lockResult.value) {
        connection.release();
        return "locked";
      }

      try {
        if (controller.signal.aborted) {
          return "stopped";
        }
        const deadlineMs = periodicTaskDeadlineMs(task.intervalMs);
        const result = await new Promise<RunRaceResult>((resolve) => {
          let settled = false;
          let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
          const finish = (outcome: RunRaceResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadlineTimer);
            controller.signal.removeEventListener("abort", onStopAbort);
            resolve(outcome);
          };

          const onStopAbort = () => {
            finish({ outcome: "stopped" });
          };

          if (controller.signal.aborted) {
            finish({ outcome: "stopped" });
            return;
          }
          controller.signal.addEventListener("abort", onStopAbort, { once: true });

          deadlineTimer = setTimeout(() => {
            controller.signal.removeEventListener("abort", onStopAbort);
            controller.abort();
            finish({ outcome: "deadline" });
          }, deadlineMs);
          deadlineTimer.unref?.();

          let runPromise: Promise<void>;
          try {
            runPromise = task.run({ signal: controller.signal });
          } catch (err) {
            runPromise = Promise.reject(err);
          }

          runPromise.then(
            () => finish({ outcome: "ran" }),
            (err) => finish({ outcome: "failed", err }),
          );
        });

        if (result.outcome === "failed") {
          log.warn({ task: name, err: result.err }, `periodic task ${name} failed`);
        } else if (result.outcome === "deadline") {
          log.warn({ task: name }, `periodic task ${name} exceeded its deadline`);
        }
        return result.outcome;
      } finally {
        let unlockPromise: Promise<void>;
        try {
          unlockPromise = connection.unlock(name);
        } catch (err) {
          unlockPromise = Promise.reject(err);
        }
        // A hung unlock stays queued on the session ahead of any later query, and
        // a failed one ends the session and its lock, so the connection is
        // returned either way instead of holding the task back.
        await awaitWithTimeout(
          unlockPromise,
          connectTimeoutMs,
          new AbortController().signal,
          () => {},
        );
        connection.release();
      }
    } finally {
      activeControllers.delete(controller);
    }
  }

  return { register, start, stop, tick };
}

const processRunner = createPeriodicTaskRunner({
  connect: async () => {
    const { sql } = await import("../db");
    return postgresPeriodicLock(sql)();
  },
  log: processLogger,
});

export function registerPeriodicTask(task: PeriodicTask): void {
  processRunner.register(task);
}

export function startPeriodicTasks(): void {
  processRunner.start();
}

export function stopPeriodicTasks(): void {
  processRunner.stop();
}
