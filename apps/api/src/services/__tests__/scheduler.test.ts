import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPeriodicTaskRunner,
  PERIODIC_TASK_NAME_PATTERN,
  type PeriodicLockConnection,
  periodicTaskDeadlineMs,
} from "../scheduler";

const lock = () => ({
  tryLock: vi.fn(async () => true),
  unlock: vi.fn(async () => undefined),
  release: vi.fn(),
});

const log = {
  warn: vi.fn(),
  info: vi.fn(),
};

describe("periodic task runner", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("refuses names, intervals and registrations it cannot schedule", () => {
    const runner = createPeriodicTaskRunner({ connect: async () => lock(), log });
    const run = async () => undefined;
    expect(() => runner.register({ name: "updates.check", intervalMs: 300_000, run })).toThrow(
      /name/,
    );
    expect(() => runner.register({ name: "a".repeat(65), intervalMs: 300_000, run })).toThrow(
      /name/,
    );
    expect(() => runner.register({ name: "demo", intervalMs: 9_999, run })).toThrow(/interval/);
    runner.register({ name: "demo", intervalMs: 10_000, run });
    expect(() => runner.register({ name: "demo", intervalMs: 10_000, run })).toThrow(/already/);
    runner.start();
    expect(() => runner.register({ name: "late", intervalMs: 10_000, run })).toThrow(/start/);
    runner.stop();
    expect(() => runner.register({ name: "demo", intervalMs: 10_000, run })).not.toThrow();
  });

  it("arms only the new revocation timer when a previous run settles after restart", async () => {
    vi.useFakeTimers();
    const runner = createPeriodicTaskRunner({ connect: async () => lock(), log, firstTickMs: 0 });
    const task = { name: "extensions-revocation-check", intervalMs: 300_000 };
    const pending = Promise.withResolvers<void>();
    runner.register({ ...task, run: () => pending.promise });
    runner.start();
    await vi.advanceTimersByTimeAsync(1);
    runner.stop();
    const run = vi.fn(async () => {});
    runner.register({ ...task, run });
    runner.start();
    pending.resolve();
    await vi.advanceTimersByTimeAsync(300_001);
    expect(run).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    runner.stop();
  });

  it("accepts every periodic task name used across operations", () => {
    for (const name of [
      "operations-sweep",
      "attention-notifications",
      "updates-check",
      "backups-tick",
      "backups-target-retention",
      "extensions-revocation-check",
    ]) {
      expect(name, name).toMatch(PERIODIC_TASK_NAME_PATTERN);
    }
  });

  it("first ticks 30 seconds after start, then an interval after the previous run settled", async () => {
    vi.useFakeTimers({ now: 0 });
    const starts: number[] = [];
    const runner = createPeriodicTaskRunner({ connect: async () => lock(), log });
    runner.register({
      name: "demo",
      intervalMs: 60_000,
      run: async () => {
        starts.push(Date.now());
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      },
    });
    runner.start();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(starts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1 + 5_000 + 60_000);
    expect(starts).toEqual([30_000, 95_000]);
    runner.stop();
  });

  it("skips a tick whose lock another process holds and releases the connection", async () => {
    const held = lock();
    held.tryLock.mockResolvedValue(false);
    const run = vi.fn(async () => undefined);
    const runner = createPeriodicTaskRunner({ connect: async () => held, log });
    runner.register({ name: "demo", intervalMs: 60_000, run });
    await expect(runner.tick("demo")).resolves.toBe("locked");
    expect(run).not.toHaveBeenCalled();
    expect(held.release).toHaveBeenCalledTimes(1);
    expect(held.unlock).not.toHaveBeenCalled();
  });

  it("warns once while the database is unreachable and once more when it is back", async () => {
    const connect = vi
      .fn<() => Promise<PeriodicLockConnection>>()
      .mockRejectedValue(new Error("ECONNREFUSED"));
    const runner = createPeriodicTaskRunner({ connect, log });
    runner.register({ name: "a-task", intervalMs: 60_000, run: async () => undefined });
    runner.register({ name: "b-task", intervalMs: 60_000, run: async () => undefined });
    for (const name of ["a-task", "b-task", "a-task"]) {
      await expect(runner.tick(name)).resolves.toBe("database-unavailable");
    }
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      {},
      "Periodic tasks are skipped: the database is unreachable",
    );
    connect.mockResolvedValue(lock());
    await expect(runner.tick("a-task")).resolves.toBe("ran");
    await expect(runner.tick("b-task")).resolves.toBe("ran");
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      {},
      "Periodic tasks run again: the database is reachable",
    );
  });

  it("treats a connect that does not answer within 10 seconds as database-unavailable and ticks again", async () => {
    vi.useFakeTimers({ now: 0 });
    const late = lock();
    let answer: ((connection: PeriodicLockConnection) => void) | undefined;
    const connect = vi
      .fn<() => Promise<PeriodicLockConnection>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      )
      .mockResolvedValue(lock());
    const runner = createPeriodicTaskRunner({ connect, log, firstTickMs: 0 });
    runner.register({ name: "demo", intervalMs: 60_000, run: async () => undefined });
    const first = runner.tick("demo");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(first).resolves.toBe("database-unavailable");
    answer?.(late);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.release).toHaveBeenCalledTimes(1);
    expect(late.tryLock).not.toHaveBeenCalled();
    runner.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(2);
    runner.stop();
  });

  it("treats a tryLock that does not answer within 10 seconds as database-unavailable and releases on late answer", async () => {
    vi.useFakeTimers({ now: 0 });
    let answer: ((acquired: boolean) => void) | undefined;
    const hung = lock();
    hung.tryLock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const runner = createPeriodicTaskRunner({ connect: async () => hung, log });
    runner.register({ name: "demo", intervalMs: 60_000, run: async () => undefined });
    const first = runner.tick("demo");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(first).resolves.toBe("database-unavailable");
    expect(hung.release).not.toHaveBeenCalled();
    answer?.(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(hung.unlock).toHaveBeenCalledWith("demo");
    expect(hung.release).toHaveBeenCalledTimes(1);
  });

  it("records a failed run, unlocks, and still releases when the unlock fails", async () => {
    const connection = lock();
    connection.unlock.mockRejectedValue(new Error("connection terminated"));
    const runner = createPeriodicTaskRunner({ connect: async () => connection, log });
    runner.register({
      name: "demo",
      intervalMs: 60_000,
      run: async () => {
        throw new Error("boom");
      },
    });
    await expect(runner.tick("demo")).resolves.toBe("failed");
    expect(connection.unlock).toHaveBeenCalledWith("demo");
    expect(connection.release).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ task: "demo" }),
      "periodic task demo failed",
    );
  });

  it("abandons a run at ten intervals, releases the lock and ticks again", async () => {
    vi.useFakeTimers({ now: 0 });
    const first = lock();
    const connections = [first, lock()];
    let signal: AbortSignal | undefined;
    const run = vi.fn(async (context: { signal: AbortSignal }) => {
      signal ??= context.signal;
      await new Promise(() => {});
    });
    const runner = createPeriodicTaskRunner({
      connect: async () => connections.shift() ?? lock(),
      log,
      firstTickMs: 0,
    });
    runner.register({ name: "stuck", intervalMs: 10_000, run });
    runner.start();
    await vi.advanceTimersByTimeAsync(100_000);
    expect(signal?.aborted).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ task: "stuck" }),
      "periodic task stuck exceeded its deadline",
    );
    expect(first.unlock).toHaveBeenCalledWith("stuck");
    expect(first.release).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(2);
    runner.stop();
  });

  it("caps the deadline at one hour", () => {
    expect(periodicTaskDeadlineMs(10_000)).toBe(100_000);
    expect(periodicTaskDeadlineMs(600_000)).toBe(3_600_000);
  });

  it("aborts a running task at stop, returns the connection and arms nothing afterwards", async () => {
    vi.useFakeTimers({ now: 0 });
    let signal: AbortSignal | undefined;
    const connection = lock();
    const run = vi.fn(async (context: { signal: AbortSignal }) => {
      signal = context.signal;
      await new Promise(() => {});
    });
    const runner = createPeriodicTaskRunner({
      connect: async () => connection,
      log,
      firstTickMs: 0,
    });
    runner.register({ name: "demo", intervalMs: 10_000, run });
    runner.start();
    await vi.advanceTimersByTimeAsync(1);
    runner.stop();
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.unlock).toHaveBeenCalledWith("demo");
    expect(connection.release).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("settles as stopped when stop lands between the lock and the run", async () => {
    const connection = lock();
    const run = vi.fn(async () => undefined);
    let reachable = false;
    const stopOnRecovery = {
      warn: vi.fn(),
      info: vi.fn(() => runner.stop()),
    };
    const runner = createPeriodicTaskRunner({
      connect: async () => {
        if (!reachable) throw new Error("connection refused");
        return connection;
      },
      log: stopOnRecovery,
    });
    runner.register({ name: "demo", intervalMs: 10_000, run });
    await expect(runner.tick("demo")).resolves.toBe("database-unavailable");
    reachable = true;
    await expect(runner.tick("demo")).resolves.toBe("stopped");
    expect(stopOnRecovery.info).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    expect(connection.unlock).toHaveBeenCalledWith("demo");
    expect(connection.release).toHaveBeenCalledTimes(1);
  });

  it("returns the connection after an unlock that never answers and ticks again", async () => {
    vi.useFakeTimers({ now: 0 });
    const hung = lock();
    hung.unlock.mockImplementation(() => new Promise(() => {}));
    const connections = [hung, lock()];
    const run = vi.fn(async () => undefined);
    const runner = createPeriodicTaskRunner({
      connect: async () => connections.shift() ?? lock(),
      log,
      firstTickMs: 0,
    });
    runner.register({ name: "demo", intervalMs: 10_000, run });
    runner.start();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(hung.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(hung.release).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(2);
    runner.stop();
  });
});
