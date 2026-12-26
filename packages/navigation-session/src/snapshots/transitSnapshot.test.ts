import {
  NATIVE_SNAPSHOT_VERSION,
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
  it("returns an independent copy of the planned destination on full snapshots only", () => {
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

    const snapshot = transitFullSnapshot(s, "unavailable");
    expect(transitFullSnapshotSchema.parse(snapshot).journey).toEqual(journey);
    expect(snapshot.journey?.waypoints).not.toBe(journey.waypoints);

    expect(transitProgressSnapshot(s)).not.toHaveProperty("journey");
  });

  it("carries the identity and itinerary a page needs to render", () => {
    const snapshot = transitFullSnapshot(session(), "unavailable");

    expect(snapshot.version).toBe(NATIVE_SNAPSHOT_VERSION);
    expect(snapshot.type).toBe("full");
    expect(snapshot.sessionId).toBe("session-t1");
    expect(snapshot.revision).toBe(6);
    expect(snapshot.kind).toBe("transit");
    expect(snapshot.itineraryFingerprint).toBe(FIXTURE_FINGERPRINT);
    expect(snapshot.itinerary).toBeTruthy();
    expect(snapshot.captures).toBeTruthy();
    expect(snapshot.currentLegIndex).toBe(0);
    expect(snapshot.currentWalkStepIndex).toBe(0);
    expect(snapshot.phase).toBe("walking");
    expect(snapshot.confidence).toBe("gps");
  });

  describe("the rotating token", () => {
    it("never appears in a full snapshot", () => {
      expect(JSON.stringify(transitFullSnapshot(session(), "unavailable"))).not.toContain(
        FIXTURE_TOKEN,
      );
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

      expect(JSON.stringify(transitFullSnapshot(nested, "unavailable"))).not.toContain(
        FIXTURE_TOKEN,
      );
    });

    it("is still reported as available, without its value", () => {
      // The page needs to know live data is possible; it has no use for the
      // value and no business holding it.
      expect(transitFullSnapshot(session(), "unavailable").liveStatus.hasLiveToken).toBe(true);
    });

    it("is reported as absent when there is none", () => {
      const noToken = session();
      noToken.payload.refreshToken = null;

      expect(transitFullSnapshot(noToken, "unavailable").liveStatus.hasLiveToken).toBe(false);
    });
  });

  it.each(["disabled", "unavailable", "scheduled"] as const)(
    "projects %s from the confirmed alert state",
    (availability) => {
      expect(transitFullSnapshot(session(), availability).alightAlertAvailability).toBe(
        availability,
      );
    },
  );

  it("reports the live and replan state without their request identifiers", () => {
    const working = session();
    working.payload.refresh = {
      status: "in-flight",
      generation: 3,
      requestId: "r-secret",
      attempts: 0,
    };

    const snapshot = transitFullSnapshot(working, "unavailable");

    expect(snapshot.liveStatus.refresh).toBe("in-flight");
    expect(JSON.stringify(snapshot)).not.toContain("r-secret");
  });

  it("does not share mutable state with the session it projected", () => {
    const current = session();
    const snapshot = transitFullSnapshot(current, "unavailable");

    (snapshot.itinerary as { legs: unknown[] }).legs.push({});

    expect((current.payload.startPackage.itinerary as { legs: unknown[] }).legs).toHaveLength(3);
  });

  it("carries no engine internals the UI cannot use", () => {
    const serialised = JSON.stringify(transitFullSnapshot(session(), "unavailable"));

    for (const internal of ["emittedEventIds", "spokenCueIds", "cueLedger", "scheduleFallback"]) {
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
      "confidence",
      "connectivity",
      "currentLegIndex",
      "currentWalkStepIndex",
      "itineraryFingerprint",
      "liveStatus",
      "phase",
      "revision",
      "sessionId",
      "status",
      "transitProgress",
      "type",
      "version",
    ]);
  });
});

describe("the shared snapshot contract", () => {
  it("produces exactly the shared shapes, with nothing extra, and the page accepts them", () => {
    const full = transitFullSnapshot(session(), "unavailable");
    const progress = transitProgressSnapshot(session());

    expect(transitFullSnapshotSchema.safeParse(full).success).toBe(true);
    expect(transitProgressSnapshotSchema.safeParse(progress).success).toBe(true);
    expect(nativeSnapshotWireSchema.safeParse(full).success).toBe(true);
    expect(nativeSnapshotWireSchema.safeParse(progress).success).toBe(true);
  });
});
