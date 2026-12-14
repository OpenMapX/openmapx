import { describe, expect, it } from "vitest";
import {
  observeWatchdogReading,
  recordWatchdogAttempt,
  WATCHDOG_BUDGET,
  WATCHDOG_EXCLUDED_SERVICE_IDS,
  WATCHDOG_EXHAUSTION_CLEAR_READINGS,
  WATCHDOG_WINDOW_MS,
  type WatchdogCandidate,
  type WatchdogReading,
  type WatchdogServiceState,
  watchdogDependentsOf,
  watchdogRefusal,
} from "../service-watchdog";

const NOW = new Date("2026-12-01T00:00:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const reading = (health?: string, state = "running", containerId = "c1"): WatchdogReading => ({
  containerId,
  state,
  ...(health ? { health } : {}),
});

describe("watchdogRefusal", () => {
  const ready: WatchdogServiceState = {
    containerId: "c1",
    everHealthy: true,
    unhealthy: 3,
    good: 0,
    attempts: [],
    exhausted: false,
  };
  const candidate: WatchdogCandidate = {
    serviceId: "photon",
    selected: true,
    leased: false,
    reading: reading("unhealthy"),
  };

  it("restarts an eligible service", () =>
    expect(watchdogRefusal(candidate, ready, true, NOW)).toBeNull());

  it.each([
    ["policy-off", {}, {}, false],
    ["not-selected", { selected: false }, {}, true],
    ["excluded", { serviceId: "ops-agent" }, {}, true],
    ["excluded", { serviceId: "api" }, {}, true],
    ["excluded", { serviceId: "traefik" }, {}, true],
    ["excluded", { serviceId: "data-manager" }, {}, true],
    ["excluded", { serviceId: "postgis" }, {}, true],
    ["excluded", { serviceId: "redis" }, {}, true],
    ["leased", { leased: true }, {}, true],
    ["exhausted", {}, { exhausted: true }, true],
    ["not-unhealthy", { reading: reading(undefined, "restarting") }, {}, true],
    ["not-unhealthy", { reading: reading(undefined, "exited") }, {}, true],
    ["not-unhealthy", { reading: reading("healthy") }, {}, true],
    ["not-unhealthy", { reading: reading("starting") }, {}, true],
    ["too-soon", {}, { unhealthy: 2 }, true],
    ["never-healthy", {}, { everHealthy: false }, true],
    ["never-healthy", { reading: reading("unhealthy", "running", "c2") }, {}, true],
    [
      "budget-spent",
      {},
      { attempts: [at(-50), at(-30), at(-1)].map((time) => time.toISOString()) },
      true,
    ],
  ] as const)("refuses as %s", (reason, over, state, policyOn) =>
    expect(watchdogRefusal({ ...candidate, ...over }, { ...ready, ...state }, policyOn, NOW)).toBe(
      reason,
    ),
  );

  it("counts only attempts within the last hour", () => {
    const attempts = [at(-61), at(-30), at(-1)].map((time) => time.toISOString());
    expect(watchdogRefusal(candidate, { ...ready, attempts }, true, NOW)).toBeNull();
  });

  it("checks in the stated order", () => {
    expect(
      watchdogRefusal({ ...candidate, serviceId: "api", selected: false }, ready, false, NOW),
    ).toBe("policy-off");
    expect(
      watchdogRefusal({ ...candidate, serviceId: "redis", leased: true }, ready, true, NOW),
    ).toBe("excluded");
    expect(
      watchdogRefusal(
        candidate,
        {
          ...ready,
          unhealthy: 1,
          attempts: [at(-3), at(-2), at(-1)].map((time) => time.toISOString()),
        },
        true,
        NOW,
      ),
    ).toBe("too-soon");
  });

  it("excludes the control plane and the services the instance cannot run without", () => {
    expect([...WATCHDOG_EXCLUDED_SERVICE_IDS].sort()).toEqual(
      ["api", "data-manager", "ops-agent", "postgis", "redis", "traefik"].sort(),
    );
  });
});

describe("observeWatchdogReading", () => {
  const observe = (readings: WatchdogReading[], start?: WatchdogServiceState, from = 0) =>
    readings.reduce<WatchdogServiceState | undefined>(
      (state, next, index) => observeWatchdogReading(state, next, at(from + index)),
      start,
    ) as WatchdogServiceState;

  it("counts consecutive unhealthy readings of a container that was healthy", () => {
    const state = observe([reading("healthy"), reading("unhealthy"), reading("unhealthy")]);
    expect(state).toMatchObject({ containerId: "c1", everHealthy: true, unhealthy: 2 });
    expect(observe([reading("starting")], state).unhealthy).toBe(0);
  });

  it("forgets health and readings for a replaced container but keeps its attempts", () => {
    const attempted = recordWatchdogAttempt(
      observe([reading("healthy"), reading("unhealthy")]),
      NOW,
    );
    const replaced = observe([reading("unhealthy", "running", "c2")], attempted, 1);
    expect(replaced).toMatchObject({
      containerId: "c2",
      everHealthy: false,
      unhealthy: 1,
      attempts: [NOW.toISOString()],
    });
  });

  it("gives up three readings after the last attempt of the budget and recovers after ten good ones", () => {
    let state = observe([reading("healthy")]);
    for (let attempt = 0; attempt < WATCHDOG_BUDGET; attempt++) {
      state = observe([reading("unhealthy"), reading("unhealthy"), reading("unhealthy")], state);
      expect(state.exhausted).toBe(false);
      state = recordWatchdogAttempt(state, at(attempt));
    }
    state = observe([reading("unhealthy"), reading("unhealthy")], state, 10);
    expect(state.exhausted).toBe(false);
    state = observe([reading("unhealthy")], state, 12);
    expect(state.exhausted).toBe(true);
    // Exhaustion holds after the attempts leave the window.
    state = observe([reading("unhealthy")], state, 10 + WATCHDOG_WINDOW_MS / 60_000);
    expect(state).toMatchObject({ exhausted: true, attempts: [] });
    const healthy = Array.from({ length: WATCHDOG_EXHAUSTION_CLEAR_READINGS }, () =>
      reading("healthy"),
    );
    state = observe(healthy.slice(1), state, 200);
    expect(state.exhausted).toBe(true);
    state = observe([reading(undefined, "exited")], state, 300);
    expect(state.exhausted).toBe(false);
  });
});

describe("watchdogDependentsOf", () => {
  it("adds every service that depends on a leased one, transitively", () => {
    const services = [
      { id: "dawarich-app", dependsOn: ["dawarich-db"] },
      { id: "dawarich-sidekiq", dependsOn: ["dawarich-app"] },
      { id: "photon", dependsOn: [] },
    ];
    expect([...watchdogDependentsOf(services, new Set(["dawarich-db"]))].sort()).toEqual([
      "dawarich-app",
      "dawarich-db",
      "dawarich-sidekiq",
    ]);
  });
});
