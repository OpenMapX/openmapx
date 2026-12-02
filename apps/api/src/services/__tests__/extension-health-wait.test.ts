import { describe, expect, it, vi } from "vitest";
import type { PsEntry } from "../../utils/docker-compose";

vi.mock("../../utils/stack-status", () => ({ dockerComposePs: vi.fn() }));

const {
  ExtensionServicesUnhealthyError,
  HEALTH_WAIT_DEADLINE_MS,
  serviceReadiness,
  waitForExtensionServicesHealthy,
} = await import("../extension-health-wait");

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
      "Services did not become healthy within 15 minutes: a (absent)",
    );
  });

  it("counts a service without a health check as healthy once it runs", async () => {
    await expect(
      waitForExtensionServicesHealthy([{ id: "a", hasHealthcheck: false }], {
        read: async () => [entry("a", "running", "none")],
        sleep: noSleep,
      }),
    ).resolves.toBeUndefined();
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
