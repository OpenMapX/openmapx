import { describe, expect, expectTypeOf, it } from "vitest";
import type { NativeToWebPayload } from "./mobileProtocol";
import { MOBILE_PROTOCOL_MAX, nativeToWebSchema } from "./mobileProtocol";
import {
  groundFullSnapshotSchema,
  type NativeSnapshot,
  transitProgressSnapshotSchema,
} from "./nativeSnapshot";

const groundFull = {
  type: "full",
  kind: "ground",
  sessionId: "s1",
  revision: 4,
  routeId: "s1:route:1",
  status: "active",
  mode: "driving",
  units: "metric",
  route: { geometry: [[8.68, 50.11]] },
  alternatives: [],
  routeSelectionIntent: "automatic",
  progress: { alongMeters: 100 },
  weakGps: false,
  offRoute: false,
  coasting: false,
  currentSpeedLimit: 50,
  measuredSpeed: { mps: 13.4, atMs: 1 },
  activeAlert: null,
  liveDataUnavailable: false,
  namesLandmarks: false,
  stopCount: 1,
  connectivity: "online",
  reroute: { status: "failed", lastFailureCode: "timeout", nextAttemptAtMs: 1 },
} as const;

const transitProgress = {
  type: "progress",
  kind: "transit",
  sessionId: "t1",
  revision: 9,
  itineraryFingerprint: "trip",
  status: "active",
  transitProgress: null,
  connectivity: "offline",
  liveStatus: { refresh: "ready", itineraryLive: true },
} as const;

function snapshotUpdate(snapshot: unknown) {
  return nativeToWebSchema.safeParse({
    protocolVersion: MOBILE_PROTOCOL_MAX,
    type: "snapshot.update",
    messageId: "m1",
    channelNonce: "n1",
    sentAtMs: 1,
    payload: { snapshot },
  });
}

describe("produced snapshots", () => {
  it("hold a native build to the complete, closed shape", () => {
    expect(groundFullSnapshotSchema.safeParse(groundFull).success).toBe(true);
    expect(transitProgressSnapshotSchema.safeParse(transitProgress).success).toBe(true);
    // Nothing extra leaves native: a raw fix would fail here.
    expect(
      groundFullSnapshotSchema.safeParse({ ...groundFull, lastAcceptedFix: { coords: [8, 50] } })
        .success,
    ).toBe(false);
    // Nor what the session keeps for its next request.
    const reroute = { status: "in-flight", requestId: "r1" };
    expect(groundFullSnapshotSchema.safeParse({ ...groundFull, reroute }).success).toBe(false);
    // Nor the key that writes the progress of a shared trip.
    for (const [schema, snapshot] of [
      [groundFullSnapshotSchema, groundFull],
      [transitProgressSnapshotSchema, transitProgress],
    ] as const) {
      const sharing = { token: "link", ownerId: "me" };
      expect(schema.safeParse({ ...snapshot, sharing }).success).toBe(true);
      expect(
        schema.safeParse({ ...snapshot, sharing: { ...sharing, publishKey: "key" } }).success,
      ).toBe(false);
    }
    // A zero speed limit is a missing value, never a limit to show.
    expect(
      groundFullSnapshotSchema.safeParse({ ...groundFull, currentSpeedLimit: 0 }).success,
    ).toBe(false);
  });
});

describe("what a page accepts", () => {
  it("accepts every produced shape, and the empty answer for no session", () => {
    expect(snapshotUpdate(groundFull).success).toBe(true);
    expect(snapshotUpdate(transitProgress).success).toBe(true);
    expect(snapshotUpdate({}).success).toBe(true);
  });

  it("accepts what a newer app adds: unknown fields and new values", () => {
    expect(
      snapshotUpdate({
        ...groundFull,
        laneGuidance: { lanes: 3 },
        status: "paused",
        mode: "scooter",
      }).success,
    ).toBe(true);
    expect(
      snapshotUpdate({ ...transitProgress, connectivity: "metered", crowding: "high" }).success,
    ).toBe(true);
  });

  it("accepts what an older app leaves out, as long as the snapshot can be placed", () => {
    const { reroute: _reroute, measuredSpeed: _speed, stopCount: _stops, ...older } = groundFull;
    expect(snapshotUpdate(older).success).toBe(true);
    expect(
      snapshotUpdate({
        type: "progress",
        kind: "ground",
        sessionId: "s1",
        revision: 5,
        routeId: "s1:route:1",
      }).success,
    ).toBe(true);
  });

  it.each([
    ["no session", { ...groundFull, sessionId: "" }],
    ["no route", (({ routeId: _id, ...rest }) => rest)(groundFull)],
    ["no kind", (({ kind: _kind, ...rest }) => rest)(groundFull)],
    ["an unknown snapshot type", { ...groundFull, type: "guess" }],
    ["a negative revision", { ...groundFull, revision: -1 }],
    ["a value of the wrong type", { ...groundFull, offRoute: "no" }],
    ["a record that is not a snapshot", { revision: 3 }],
  ])("refuses a snapshot with %s", (_label, snapshot) => {
    expect(snapshotUpdate(snapshot).success).toBe(false);
  });
});

// The bridge supplies the correlation ID. Payloads for different messages must stay distinct.
expectTypeOf<{ snapshot: NativeSnapshot }>().toExtend<NativeToWebPayload<"snapshot.update">>();
expectTypeOf<NativeToWebPayload<"session.prepared">>().toEqualTypeOf<{
  sessionId: string;
  revision: number;
}>();
expectTypeOf<NativeToWebPayload<"session.updated">>().not.toExtend<
  NativeToWebPayload<"session.stopped">
>();
const stopNotice = { sessionId: "s1", finalStatus: "stopped", revision: 1 } as const;
// @ts-expect-error A snapshot update carries a snapshot, not a stop notice.
const wrong: NativeToWebPayload<"snapshot.update"> = stopNotice;
void wrong;
