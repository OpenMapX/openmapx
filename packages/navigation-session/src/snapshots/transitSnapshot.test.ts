import {
  nativeSnapshotWireSchema,
  type TransitMobileSession,
  transitFullSnapshotSchema,
  transitProgressSnapshotSchema,
} from "@openmapx/core/navigation";
import { describe, expect, it } from "vitest";
import {
  FIXTURE_FINGERPRINT,
  FIXTURE_TOKEN,
  transitSessionFixture,
} from "../testing/transitFixture";
import { transitFullSnapshot, transitProgressSnapshot } from "./transitSnapshot";

function session(overrides: Partial<TransitMobileSession> = {}): TransitMobileSession {
  return transitSessionFixture({ revision: 6, ...overrides });
}

describe("transitFullSnapshot", () => {
  it("returns the planned destination on full snapshots only", () => {
    const s = session();
    const journey = {
      version: 2 as const,
      mode: "transit" as const,
      waypoints: [
        { lng: 7, lat: 50 },
        { lng: 8, lat: 51, label: "Museum", place: { placeId: "osm:node/9" } },
      ],
    };
    s.payload.startPackage.journey = journey;

    const snapshot = transitFullSnapshot(s);
    expect(transitFullSnapshotSchema.parse(snapshot).journey).toEqual(journey);
    expect(transitProgressSnapshot(s)).not.toHaveProperty("journey");
  });

  it("carries the identity and itinerary a page needs to render", () => {
    const snapshot = transitFullSnapshot(session());

    expect(snapshot.type).toBe("full");
    expect(snapshot.sessionId).toBe("session-t1");
    expect(snapshot.revision).toBe(6);
    expect(snapshot.kind).toBe("transit");
    expect(snapshot.itineraryFingerprint).toBe(FIXTURE_FINGERPRINT);
    expect(snapshot.itinerary).toBeTruthy();
    expect(snapshot.captures).toBeTruthy();
    expect(snapshot.transitProgress).toMatchObject({ currentLegIndex: 0, phase: "walking" });
  });

  describe("the rotating token", () => {
    it("never appears in a full snapshot", () => {
      expect(JSON.stringify(transitFullSnapshot(session()))).not.toContain(FIXTURE_TOKEN);
    });

    it("never appears in a progress snapshot", () => {
      expect(JSON.stringify(transitProgressSnapshot(session()))).not.toContain(FIXTURE_TOKEN);
    });

    it("is not leaked by a nested field the server added", () => {
      // Stripping is key-based, so a token the server moves somewhere new does
      // not start leaking the day it moves.
      const nested = session();
      (nested.payload.startPackage.itinerary as Record<string, unknown>).meta = {
        deep: { refreshToken: FIXTURE_TOKEN },
      };

      expect(JSON.stringify(transitFullSnapshot(nested))).not.toContain(FIXTURE_TOKEN);
    });

    it("is reported as there or not, without its value", () => {
      const current = session();
      expect(transitFullSnapshot(current).liveStatus.itineraryLive).toBe(true);
      current.payload.refreshToken = null;
      expect(transitFullSnapshot(current).liveStatus.itineraryLive).toBe(false);
    });
  });

  it("shows the link of a shared trip, never the key that writes its progress", () => {
    const shared = {
      ...session(),
      sharing: { publishKey: "publish-key", token: "link-token", ownerId: "me", askedAtMs: 1 },
    };
    for (const snapshot of [transitFullSnapshot(shared), transitProgressSnapshot(shared)]) {
      expect(snapshot.sharing).toEqual({ token: "link-token", ownerId: "me" });
      expect(JSON.stringify(snapshot)).not.toContain("publish-key");
    }
  });

  it("warns of old times only while a ride is ahead", () => {
    const current = session();
    current.payload.refresh = { status: "broken", generation: 3, attempts: 1 };
    expect(transitFullSnapshot(current).liveStatus.refresh).toBe("broken");
    current.payload.tickState.currentLegIndex = 2;
    expect(transitFullSnapshot(current).liveStatus.refresh).toBe("ready");
  });

  it("reports the live and replan state without their request identifiers", () => {
    const working = session();
    working.payload.refresh = {
      status: "in-flight",
      generation: 3,
      requestId: "r-secret",
      attempts: 0,
    };

    const snapshot = transitFullSnapshot(working);

    expect(snapshot.liveStatus.refresh).toBe("in-flight");
    expect(JSON.stringify(snapshot)).not.toContain("r-secret");
  });

  it("carries no engine internals the UI cannot use", () => {
    const serialised = JSON.stringify(transitFullSnapshot(session()));

    for (const internal of ["emittedEventIds", "cueLedger", "legEnteredAtMs"]) {
      expect(serialised).not.toContain(internal);
    }
  });
});

describe("transitProgressSnapshot", () => {
  it("carries the identity a consumer needs to apply it safely", () => {
    const snapshot = transitProgressSnapshot(session());

    expect(snapshot.type).toBe("progress");
    expect(snapshot.sessionId).toBe("session-t1");
    expect(snapshot.revision).toBe(6);
    expect(snapshot.itineraryFingerprint).toBe(FIXTURE_FINGERPRINT);
  });

  it("carries only what changes while travelling", () => {
    const snapshot = transitProgressSnapshot(session()) as unknown as Record<string, unknown>;

    expect(Object.keys(snapshot).sort()).toEqual([
      "connectivity",
      "itineraryFingerprint",
      "kind",
      "liveStatus",
      "revision",
      "sessionId",
      "status",
      "transitProgress",
      "type",
    ]);
  });
});

describe("the shared snapshot contract", () => {
  it("produces exactly the shared shapes, with nothing extra, and the page accepts them", () => {
    const full = transitFullSnapshot(session());
    const progress = transitProgressSnapshot(session());

    expect(transitFullSnapshotSchema.safeParse(full).success).toBe(true);
    expect(transitProgressSnapshotSchema.safeParse(progress).success).toBe(true);
    expect(nativeSnapshotWireSchema.safeParse(full).success).toBe(true);
    expect(nativeSnapshotWireSchema.safeParse(progress).success).toBe(true);
  });
});
