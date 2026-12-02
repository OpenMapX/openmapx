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

    it("never counts a crash loop that Docker restarts between reads as healthy", async () => {
      const clockAt = ticking(5_000);
      // Up on every read, but started again each time: Docker restarted it in between.
      const read = clockAt.read((time) => [run(new Date(time).toISOString(), time / 5_000)]);
      const error = await waitForExtensionServicesHealthy(unchecked, {
        read,
        sleep: noSleep,
        now: clockAt.now,
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ExtensionServicesUnhealthyError);
      expect((error as Error).message).toBe(
        "Service a stopped while starting (running, none, restarted since the last read)",
      );
      // The first read sees it up; each of the next three sees a new start.
      expect(read).toHaveBeenCalledTimes(4);
    });

    it("starts its settle time again when the restart count changes or it is seen restarting", async () => {
      const clockAt = ticking(1_000);
      const read = clockAt.read((time) =>
        time === 3_000
          ? [restarting("a")]
          : [run("2026-11-30T08:00:00.000Z", time >= 6_000 ? 1 : 0)],
      );
      await expect(
        waitForExtensionServicesHealthy(unchecked, {
          read,
          sleep: noSleep,
          now: clockAt.now,
          stableRunningMs: 4_000,
        }),
      ).resolves.toBeUndefined();
      // Unchanged from 6 s on: ready at 10 s.
      expect(read).toHaveBeenCalledTimes(11);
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
