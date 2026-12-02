import { describe, expect, it, vi } from "vitest";
import type { ServiceObservation } from "../../utils/stack-status";

vi.mock("../../utils/stack-status", () => ({ inspectServiceStates: vi.fn() }));

const {
  ExtensionServicesUnhealthyError,
  HEALTH_WAIT_DEADLINE_MS,
  STABLE_RUNNING_MS,
  serviceReadiness,
  waitForExtensionServicesHealthy,
} = await import("../extension-health-wait");

type PsEntry = ServiceObservation;
const entry = (service: string, state: PsEntry["state"], health: PsEntry["health"]): PsEntry => ({
  service,
  state,
  health,
});
const healthy = (service: string) => entry(service, "running", "healthy");
const starting = (service: string) => entry(service, "running", "starting");
const unhealthy = (service: string) => entry(service, "running", "unhealthy");
const restarting = (service: string) => entry(service, "restarting", "unknown");
const two = [
  { id: "a", hasHealthcheck: true },
  { id: "b", hasHealthcheck: true },
];
const noSleep = async () => {};
/** A clock that answers each value once, then keeps answering the last. */
const clock = (...values: number[]) => {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)] ?? 0;
};
const sequence = (reads: PsEntry[][]) => {
  let index = 0;
  return vi.fn(async () => reads[Math.min(index++, reads.length - 1)] ?? []);
};

describe("service readiness", () => {
  it.each([
    [{ state: "running", health: "healthy" }, true, "ready"],
    [{ state: "running", health: "none" }, false, "ready"],
    [{ state: "running", health: "none" }, true, "waiting"],
    [{ state: "running", health: "starting" }, true, "waiting"],
    [{ state: "running", health: "unhealthy" }, true, "waiting"],
    [{ state: "restarting", health: "unknown" }, true, "failed"],
    [{ state: "not-running", health: "unknown" }, false, "failed"],
    [undefined, true, "failed"],
  ] as const)("readiness of %j with healthcheck %s is %s", (entry, hasHealthcheck, expected) => {
    expect(serviceReadiness(entry, hasHealthcheck)).toBe(expected);
  });
});

describe("waiting until an extension's services are healthy", () => {
  it("resolves once every service is healthy", async () => {
    const read = sequence([
      [starting("a"), healthy("b")],
      [healthy("a"), healthy("b")],
    ]);
    await expect(
      waitForExtensionServicesHealthy(two, { read, sleep: noSleep }),
    ).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("names the services that are not healthy at the deadline", async () => {
    await expect(
      waitForExtensionServicesHealthy(two, {
        read: async () => [unhealthy("a"), healthy("b")],
        sleep: noSleep,
        now: clock(0, 16 * 60_000),
      }),
    ).rejects.toThrow("Services did not become healthy within 15 minutes: a (running, unhealthy)");
  });

  it.each([
    ["absent from the list", async () => [healthy("b")]],
    ["restarting", async () => [restarting("a"), healthy("b")]],
  ])("fails after three reads when a service is %s", async (_label, read) => {
    const counted = vi.fn(read);
    await expect(
      waitForExtensionServicesHealthy(two, { read: counted, sleep: noSleep }),
    ).rejects.toThrow("Service a stopped while starting");
    expect(counted).toHaveBeenCalledTimes(3);
  });

  it("does not fail a service that is absent twice and then running", async () => {
    const read = sequence([[healthy("b")], [healthy("b")], [healthy("a"), healthy("b")]]);
    await expect(
      waitForExtensionServicesHealthy(two, { read, sleep: noSleep }),
    ).resolves.toBeUndefined();
  });

  it("says absent for a missing entry at the deadline and counts a failed read as waiting", async () => {
    let calls = 0;
    const error = await waitForExtensionServicesHealthy(two, {
      read: async () => {
        calls += 1;
        if (calls === 1) throw new Error("agent unavailable");
        return [healthy("b")];
      },
      sleep: noSleep,
      now: clock(0, 0, 16 * 60_000),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ExtensionServicesUnhealthyError);
    expect((error as Error).message).toBe(
      "Services did not become healthy within 15 minutes: a (absent); the last failed read: read failed",
    );
  });

  describe("a service without a health check", () => {
    const unchecked = [{ id: "a", hasHealthcheck: false }];
    const run = (startedAt: string, restartCount: number): ServiceObservation => ({
      ...entry("a", "running", "none"),
      startedAt,
      restartCount,
    });
    /** A clock that advances by `step` on every read. */
    const ticking = (step: number) => {
      let time = -step;
      return {
        now: () => time,
        read: (observe: (time: number) => ServiceObservation[]) =>
          vi.fn(async () => {
            time += step;
            return observe(time);
          }),
      };
    };

    it("counts as healthy only after it has run unchanged for its settle time", async () => {
      const clockAt = ticking(5_000);
      const read = clockAt.read(() => [run("2026-11-30T08:00:00.000Z", 0)]);
      await expect(
        waitForExtensionServicesHealthy(unchecked, { read, sleep: noSleep, now: clockAt.now }),
      ).resolves.toBeUndefined();
      // Seen at 0 s and then every 5 s up to 30 s.
      expect(read).toHaveBeenCalledTimes(7);
      expect(STABLE_RUNNING_MS).toBe(30_000);
    });

    it("fails at once when Docker restarted it between two reads", async () => {
      const clockAt = ticking(5_000);
      // Up on every read, but started again each time: Docker restarted it in between.
      const read = clockAt.read((time) => [run(new Date(time).toISOString(), time / 5_000)]);
      const error = await waitForExtensionServicesHealthy(unchecked, {
        read,
        sleep: noSleep,
        now: clockAt.now,
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ExtensionServicesUnhealthyError);
      expect((error as Error).message).toBe("Service a restarted while starting (running, none)");
      expect((error as InstanceType<typeof ExtensionServicesUnhealthyError>).serviceIds).toEqual([
        "a",
      ]);
      expect(read).toHaveBeenCalledTimes(2);
    });

    it.each([
      [2, 3],
      [4, 5],
    ])("fails a crash loop of %i-read runs at its first restart", async (runReads, failingRead) => {
      const clockAt = ticking(5_000);
      // Each run lasts `runReads` reads of 5 s, then Docker starts it again.
      const read = clockAt.read((time) => {
        const index = Math.floor(time / 5_000 / runReads);
        return [run(new Date(index * runReads * 5_000).toISOString(), index)];
      });
      await expect(
        waitForExtensionServicesHealthy(unchecked, { read, sleep: noSleep, now: clockAt.now }),
      ).rejects.toThrow("Service a restarted while starting");
      expect(read).toHaveBeenCalledTimes(failingRead);
    });

    it("fails when it comes back with a new start after it was seen restarting", async () => {
      const clockAt = ticking(1_000);
      const read = clockAt.read((time) =>
        time === 3_000
          ? [restarting("a")]
          : [run("2026-11-30T08:00:00.000Z", time >= 4_000 ? 1 : 0)],
      );
      await expect(
        waitForExtensionServicesHealthy(unchecked, { read, sleep: noSleep, now: clockAt.now }),
      ).rejects.toThrow("Service a restarted while starting (running, none)");
      expect(read).toHaveBeenCalledTimes(5);
    });

    it("passes a slow start that runs unchanged once it is up", async () => {
      const clockAt = ticking(5_000);
      // Created, not yet running, for a minute; then up for good.
      const read = clockAt.read((time) =>
        time < 60_000
          ? [{ ...entry("a", "created", "unknown") }]
          : [run("2026-11-30T08:01:00.000Z", 0)],
      );
      await expect(
        waitForExtensionServicesHealthy(unchecked, { read, sleep: noSleep, now: clockAt.now }),
      ).resolves.toBeUndefined();
      // Up from 60 s; ready once it has run for 30 s.
      expect(read).toHaveBeenCalledTimes(19);
    });

    it("leaves a service with a health check as it was", async () => {
      await expect(
        waitForExtensionServicesHealthy([{ id: "a", hasHealthcheck: true }], {
          read: async () => [healthy("a")],
          sleep: noSleep,
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe("a service with a health check", () => {
    const checked = [{ id: "a", hasHealthcheck: true }];
    let time = 0;
    const now = () => time;
    const observed = (
      health: PsEntry["health"],
      startedAt: string,
      restartCount: number,
    ): ServiceObservation => ({ ...entry("a", "running", health), startedAt, restartCount });
    const reads = (observe: (time: number) => ServiceObservation[]) => {
      time = -5_000;
      return vi.fn(async () => {
        time += 5_000;
        return observe(time);
      });
    };

    it("passes a slow start that stays starting for minutes and is never restarted", async () => {
      const read = reads((at) => [
        observed(at < 10 * 60_000 ? "starting" : "healthy", "2026-11-30T08:00:00.000Z", 0),
      ]);
      await expect(
        waitForExtensionServicesHealthy(checked, { read, sleep: noSleep, now }),
      ).resolves.toBeUndefined();
      expect(read).toHaveBeenCalledTimes(121);
    });

    it("tolerates one restart while Docker's health check still governs", async () => {
      const read = reads((at) =>
        at < 10_000
          ? [observed("starting", "2026-11-30T08:00:00.000Z", 0)]
          : [observed(at < 30_000 ? "starting" : "healthy", "2026-11-30T08:00:09.000Z", 1)],
      );
      await expect(
        waitForExtensionServicesHealthy(checked, { read, sleep: noSleep, now }),
      ).resolves.toBeUndefined();
    });

    it("fails a crash loop at its third restart even while it reports starting", async () => {
      // A run lasts two reads; the health check never gets to call it unhealthy.
      const read = reads((at) => {
        const run = Math.floor(at / 10_000);
        return [observed("starting", new Date(run * 10_000).toISOString(), run)];
      });
      const error = await waitForExtensionServicesHealthy(checked, {
        read,
        sleep: noSleep,
        now,
      }).catch((caught: unknown) => caught);
      expect((error as Error).message).toBe(
        "Service a restarted 3 times while starting (running, starting)",
      );
      // New starts at 10 s, 20 s and 30 s.
      expect(read).toHaveBeenCalledTimes(7);
    });
  });

  it("needs every entry of a service to be healthy", async () => {
    const read = sequence([
      [healthy("a"), starting("a"), healthy("b")],
      [healthy("a"), healthy("a"), healthy("b")],
    ]);
    await expect(
      waitForExtensionServicesHealthy(two, { read, sleep: noSleep }),
    ).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
    await expect(
      waitForExtensionServicesHealthy(two, {
        read: async () => [healthy("a"), restarting("a"), healthy("b")],
        sleep: noSleep,
      }),
    ).rejects.toThrow("Service a stopped while starting");
  });

  it("names the cause of the reads that failed at the deadline", async () => {
    const { ApiOpsError } = await import("../ops-client");
    const unread = await waitForExtensionServicesHealthy(two, {
      read: async () => {
        throw new Error("Ops agent configuration is unavailable");
      },
      sleep: noSleep,
      now: clock(0, 16 * 60_000),
    }).catch((caught: unknown) => caught);
    expect((unread as Error).message).toBe(
      "Services did not become healthy within 15 minutes: a (not read: ops agent configuration unavailable), b (not read: ops agent configuration unavailable)",
    );
    let calls = 0;
    const earlier = await waitForExtensionServicesHealthy(two, {
      read: async () => {
        calls += 1;
        if (calls === 1) throw new ApiOpsError("runtime");
        if (calls === 2) throw new Error("socket hang up with a secret-looking detail");
        return [starting("a"), healthy("b")];
      },
      sleep: noSleep,
      now: clock(0, 0, 0, 16 * 60_000),
    }).catch((caught: unknown) => caught);
    expect((earlier as Error).message).toBe(
      "Services did not become healthy within 15 minutes: a (running, starting); the last failed read: read failed",
    );
  });

  it("polls at its interval up to its deadline and stops when cancelled", async () => {
    const sleep = vi.fn(async () => {});
    const controller = new AbortController();
    const read = vi.fn(async () => {
      if (read.mock.calls.length === 2) controller.abort();
      return [starting("a"), healthy("b")];
    });
    await expect(
      waitForExtensionServicesHealthy(two, { read, sleep, signal: controller.signal }),
    ).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(5_000);
    expect(HEALTH_WAIT_DEADLINE_MS).toBe(15 * 60_000);
  });
});
