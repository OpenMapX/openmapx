import type { MobileNavigationSession } from "@openmapx/core/navigation";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { groundSessionFixture, transitSessionFixture } from "@openmapx/navigation-session/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeLocks } from "@/test/locks";
import {
  forgetSavedTrip,
  offerOf,
  readSavedTrip,
  savedTripOf,
  TripCheckpoint,
} from "./tripCheckpoint";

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
const ride = transitSessionFixture({ status: "active" });
const NOW = session.startedAtMs;
const [startedAtMs, expiresAtMs] = [Date.now(), Date.now() + 60_000];
const kept = {
  ownerId: "me",
  session: { ...session, startedAtMs, updatedAtMs: startedAtMs, expiresAtMs },
};
const sharing = { publishKey: "the-key-that-writes-1", token: "link", ownerId: "me" };
/** Lets the claim and the storage finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const { startPackage } = ride.payload;
const rideOf = (legs: unknown[]) => ({
  ...ride,
  payload: { ...ride.payload, startPackage: { ...startPackage, itinerary: { legs } } },
});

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
    ["a public transport trip", ride],
  ])("brings back %s with its owner", async (_what, trip) => {
    checkpointOf("me").save(trip, NOW);
    await settle();
    await expect(readSavedTrip(NOW)).resolves.toEqual({ ownerId: "me", session: trip });
  });

  it("keeps nothing while it is not known whose trip it is", async () => {
    checkpointOf(undefined).save(session, NOW);
    await settle();
    expect(store.writes).toBe(0);
    checkpointOf(null).save(session, NOW);
    await settle();
    expect(store.kept).toMatchObject({ ownerId: null });
  });

  it("writes a position now and then, and another route at once", async () => {
    const checkpoint = checkpointOf("me");
    checkpoint.save(session, NOW);
    await settle();
    checkpoint.save({ ...session, revision: 5 }, NOW + 1_000);
    await settle();
    expect(store.writes).toBe(1);
    checkpoint.save({ ...session, revision: 6 }, NOW + 15_000);
    await settle();
    expect(store.writes).toBe(2);

    const { payload } = session;
    const rerouted = {
      ...session,
      payload: { ...payload, startPackage: { ...payload.startPackage } },
    } as MobileNavigationSession;
    checkpoint.save(rerouted, NOW + 16_000);
    await settle();
    expect(store.writes).toBe(3);
  });

  it.each([
    ["what the rider said", { lastActionId: "action-2" }],
    ["the next leg", { currentLegIndex: 1 }],
    ["that the rider is on board", { phase: "riding" as const }],
  ])("writes %s at once", async (_what, change) => {
    const checkpoint = checkpointOf("me");
    checkpoint.save(ride, NOW);
    await settle();
    const { payload } = ride;
    const tickState = { ...payload.tickState, ...change };
    checkpoint.save({ ...ride, payload: { ...payload, tickState } }, NOW + 1_000);
    await settle();
    expect(store.kept).toMatchObject({ session: { payload: { tickState: change } } });
  });

  it("writes at once what the people who follow the trip were told, and that it is not shared any more", async () => {
    const checkpoint = checkpointOf("me");
    checkpoint.save({ ...session, sharing }, NOW);
    checkpoint.save({ ...session, sharing: { ...sharing, askedAtMs: NOW } }, NOW + 1_000);
    await settle();
    expect(store.kept).toMatchObject({ session: { sharing: { askedAtMs: NOW } } });
    checkpoint.save(session, NOW + 2_000);
    await settle();
    expect(store.kept).not.toHaveProperty("session.sharing");
  });

  it("forgets a trip that arrived, unless the walk from the car park is still to come", async () => {
    const checkpoint = checkpointOf("me");
    checkpoint.save(session, NOW);
    await settle();
    checkpoint.save({ ...session, status: "arrived" }, NOW);
    await settle();
    expect(store.kept).toBeUndefined();

    if (session.kind !== "ground") throw new Error("fixture");
    const { payload } = session;
    const waypoints = [
      { lng: 8, lat: 50 },
      { lng: 9, lat: 51, label: "Museum" },
    ];
    const journey = { version: 2 as const, mode: "driving" as const, waypoints };
    const startPackage = { ...payload.startPackage, parkingLeg: true, journey };
    checkpoint.save({ ...session, status: "arrived", payload: { ...payload, startPackage } }, NOW);
    await settle();
    expect(store.kept).toMatchObject({ session: { status: "arrived" } });
  });
});

describe("a browser with two tabs", () => {
  const other = { ...session, sessionId: "other" };

  beforeEach(() => vi.stubGlobal("navigator", { locks: fakeLocks() }));
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the trip of the first until that has ended", async () => {
    const [first, second] = [checkpointOf("me"), checkpointOf("me")];
    first.save(session, NOW);
    second.save(other, NOW);
    await settle();
    expect(store.kept).toMatchObject({ session: { sessionId: session.sessionId } });

    second.clear();
    await settle();
    expect(store.kept).toMatchObject({ session: { sessionId: session.sessionId } });

    second.save(other, NOW + 1_000);
    first.clear();
    await settle();
    expect(store.kept).toBeUndefined();
    second.save(other, NOW + 2_000);
    await settle();
    expect(store.kept).toMatchObject({ session: { sessionId: "other" } });
  });

  it("offers a trip only once no tab guides along it", async () => {
    const guiding = checkpointOf("me");
    guiding.save(session, NOW);
    await settle();
    const offered = vi.fn();
    void savedTripOf("me", new AbortController().signal).then(offered);
    await settle();
    expect(offered).not.toHaveBeenCalled();
    guiding.clear();
    await settle();
    expect(offered).toHaveBeenCalledWith(null);

    const search = new AbortController();
    guiding.save(session, NOW);
    await settle();
    const given = savedTripOf("me", search.signal);
    search.abort();
    await expect(given).rejects.toThrow();
  });

  it("goes on with a trip in one tab only", async () => {
    store.kept = kept;
    const { sessionId, revision } = session;
    const offered = { sessionId, revision };
    const take = (state: typeof offered, wanted = true) =>
      checkpointOf(undefined).take(state, () => wanted);
    await expect(take({ ...offered, sessionId: "other" })).resolves.toBeNull();
    // Another tab went on with the trip and was closed since this one offered it.
    await expect(take({ ...offered, revision: revision - 1 })).resolves.toBeNull();
    await expect(take(offered, false)).resolves.toBeNull();
    await settle();

    expect(await take(offered)).toMatchObject({ ownerId: "me", session: { sessionId } });
    await expect(take(offered)).resolves.toBeNull();
  });
});

describe("a trip that is not wanted any more", () => {
  it("is removed, but not one that came after it", async () => {
    store.kept = kept;
    await forgetSavedTrip({ ...session, sessionId: "before" });
    expect(store.kept).toBeDefined();
    await forgetSavedTrip(session);
    expect(store.kept).toBeUndefined();
  });

  it("stays when another tab went on with it since it was offered", async () => {
    store.kept = { ...kept, session: { ...kept.session, revision: session.revision + 40 } };
    await forgetSavedTrip(session);
    expect(store.kept).toBeDefined();
  });

  describe("and is shared", () => {
    const told: { url: string; credentials: string; body: unknown }[] = [];
    const { signal } = new AbortController();
    const ended = {
      url: "/api/shares/trips/progress",
      credentials: "omit",
      body: { publishKey: sharing.publishKey, revision: 0, progress: { status: "ended" } },
    };

    beforeEach(() => {
      told.length = 0;
      store.kept = { ...kept, session: { ...kept.session, sharing } };
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        told.push({ url: new URL(url).pathname, credentials: String(init.credentials), body });
        throw new TypeError("no connection");
      });
    });
    afterEach(() => vi.unstubAllGlobals());

    it.each([
      ["the user does not go on with it", () => forgetSavedTrip(session)],
      ["another account is signed in", () => savedTripOf("you", signal)],
    ])("is removed and tells the people with the link once %s", async (_why, discard) => {
      await discard();
      await settle();
      expect(store.kept).toBeUndefined();
      expect(told).toEqual([ended]);
    });

    it.each([
      ["offered", () => savedTripOf("me", signal)],
      ["taken up", () => checkpointOf(undefined).take(session, () => true)],
    ])(
      "is %s without the share that another account made of it, which ends",
      async (_how, read) => {
        const foreign = { ...sharing, ownerId: "you" };
        store.kept = { ...kept, session: { ...kept.session, sharing: foreign } };
        expect(await read()).toMatchObject({ ownerId: "me" });
        await settle();
        expect(store.kept).toEqual(kept);
        expect(told).toEqual([ended]);
      },
    );

    it("ends the share of another account after the arrival too", async () => {
      const foreign = { ...sharing, ownerId: "you" };
      const arrived = { ...kept.session, status: "arrived" as const };
      store.kept = { ...kept, session: { ...arrived, sharing: foreign } };
      expect(await savedTripOf("me", signal)).toMatchObject({ ownerId: "me" });
      await settle();
      expect(told).toEqual([ended]);
    });

    it("tells them nothing while the trip can still go on", async () => {
      await savedTripOf("me", signal);
      await forgetSavedTrip({ ...session, sessionId: "before" });
      await settle();
      expect(told).toEqual([]);
    });
  });

  it("is offered to its own account and removed for another", async () => {
    store.kept = kept;
    const { signal } = new AbortController();
    await expect(savedTripOf("me", signal)).resolves.toEqual(offerOf(kept));
    await expect(savedTripOf("you", signal)).resolves.toBeNull();
    expect(store.kept).toBeUndefined();
  });
});

describe("reading a kept trip", () => {
  it.each([
    ["is too old", { ownerId: "me", session }, session.expiresAtMs],
    ["has no owner", { session }, NOW],
    ["cannot be read", { ownerId: "me", session: { schemaVersion: 1 } }, NOW],
    ["has no legs", { ownerId: "me", session: rideOf([]) }, NOW],
    ["leads nowhere", { ownerId: "me", session: rideOf([{}]) }, NOW],
    ["is from an earlier version", { route: {}, savedAtMs: NOW }, NOW],
  ])("removes one that %s", async (_why, kept, atMs) => {
    store.kept = kept;
    await expect(readSavedTrip(atMs)).resolves.toBeNull();
    expect(store.kept).toBeUndefined();
  });

  it("offers what names the trip, without its keys and its last position", () => {
    const { itinerary } = startPackage;
    const offer = offerOf({ ownerId: "me", session: { ...ride, sharing } });
    expect(offer).toEqual({
      ownerId: "me",
      sessionId: ride.sessionId,
      revision: ride.revision,
      arrivedAtParking: false,
      shared: true,
      title: (itinerary as unknown as TripItinerary).legs.at(-1)?.to.name,
      route: null,
    });
    expect(offer.title).toBeTruthy();
    expect(offerOf({ ownerId: "me", session: ride }).shared).toBe(false);
  });

  it("finds nothing when none was kept", async () => {
    await expect(readSavedTrip(NOW)).resolves.toBeNull();
  });
});
