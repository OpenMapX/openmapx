import type { MobileNavigationSession } from "@openmapx/core/navigation";
import { groundSessionFixture, transitSessionFixture } from "@openmapx/navigation-session/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readSavedTrip, TripCheckpoint } from "./tripCheckpoint";

const store = vi.hoisted(() => ({ kept: undefined as unknown, writes: 0 }));
vi.mock("../../idbStore", () => ({
  idbGet: async () => structuredClone(store.kept),
  idbSet: async (_key: string, value: unknown) => {
    store.kept = structuredClone(value);
    store.writes += 1;
  },
  idbDelete: async () => {
    store.kept = undefined;
  },
}));

const session = groundSessionFixture({ status: "active" });
const NOW = session.startedAtMs;

function checkpointOf(ownerId: string | null | undefined) {
  const checkpoint = new TripCheckpoint();
  checkpoint.ownerId = ownerId;
  return checkpoint;
}

beforeEach(() => {
  store.kept = undefined;
  store.writes = 0;
});

describe("keeping a trip", () => {
  it.each([
    ["a road trip", session],
    ["a public transport trip", transitSessionFixture({ status: "active" })],
  ])("brings back %s with its owner", async (_what, trip) => {
    checkpointOf("me").save(trip, NOW);
    await expect(readSavedTrip(NOW)).resolves.toEqual({ ownerId: "me", session: trip });
  });

  it("keeps nothing while it is not known whose trip it is", () => {
    checkpointOf(undefined).save(session, NOW);
    expect(store.writes).toBe(0);
    checkpointOf(null).save(session, NOW);
    expect(store.kept).toMatchObject({ ownerId: null });
  });

  it("writes a position now and then, and another route at once", () => {
    const checkpoint = checkpointOf("me");
    checkpoint.save(session, NOW);
    checkpoint.save({ ...session, revision: 5 }, NOW + 1_000);
    expect(store.writes).toBe(1);
    checkpoint.save({ ...session, revision: 6 }, NOW + 15_000);
    expect(store.writes).toBe(2);

    const { payload } = session;
    const rerouted = {
      ...session,
      payload: { ...payload, startPackage: { ...payload.startPackage } },
    } as MobileNavigationSession;
    checkpoint.save(rerouted, NOW + 16_000);
    expect(store.writes).toBe(3);
  });

  it("forgets a trip that arrived, unless the walk from the car park is still to come", () => {
    const checkpoint = checkpointOf("me");
    checkpoint.save(session, NOW);
    checkpoint.save({ ...session, status: "arrived" }, NOW);
    expect(store.kept).toBeUndefined();

    if (session.kind !== "ground") throw new Error("fixture");
    const { payload } = session;
    const journey = { version: 2 as const, mode: "driving" as const, waypoints: [] };
    const startPackage = { ...payload.startPackage, parkingLeg: true, journey };
    checkpoint.save({ ...session, status: "arrived", payload: { ...payload, startPackage } }, NOW);
    expect(store.kept).toMatchObject({ session: { status: "arrived" } });
  });
});

describe("reading a kept trip", () => {
  it.each([
    ["is too old", { ownerId: "me", session }, session.expiresAtMs],
    ["has no owner", { session }, NOW],
    ["cannot be read", { ownerId: "me", session: { schemaVersion: 1 } }, NOW],
    ["is from an earlier version", { route: {}, savedAtMs: NOW }, NOW],
  ])("removes one that %s", async (_why, kept, atMs) => {
    store.kept = kept;
    await expect(readSavedTrip(atMs)).resolves.toBeNull();
    expect(store.kept).toBeUndefined();
  });

  it("finds nothing when none was kept", async () => {
    await expect(readSavedTrip(NOW)).resolves.toBeNull();
  });
});
