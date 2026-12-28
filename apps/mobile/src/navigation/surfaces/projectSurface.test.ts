import {
  FIXTURE_TOKEN,
  groundSessionFixture,
  transitItineraryFixture,
  transitSessionFixture,
} from "@openmapx/navigation-session/testing";
import { nth } from "../../testing/nth";
import { projectSurface } from "./projectSurface";
import { surfaceText } from "./surfaceModel";

const now = 1_700_000_100_000;
function requireProjection(s: Parameters<typeof projectSurface>[0]) {
  const projected = projectSurface(s, now);
  if (!projected) throw new Error("expected a surface");
  return projected;
}
function ground() {
  const s = groundSessionFixture({ status: "active" });
  s.lastAcceptedFix = { coords: [1, 2], accuracy: 5, timestampMs: now };
  s.payload.progress = {
    currentStepIndex: 0,
    distanceToNextManeuver: 200,
    distanceRemaining: 1200,
    durationRemaining: 300,
  };
  return s;
}
it("projects a bounded maneuver, distance and ETA without location or route data", () => {
  const p = requireProjection(ground());
  expect(p.instruction).toContain("Beispielstraße");
  expect(p.detail).toContain("1.2 km");
  expect(p.staleAtMs).toBe(now + 60_000);
  expect(JSON.stringify(p)).not.toMatch(/geometry|coords|accuracy|destinationWaypoints/);
});
it("names the distance once when only the end is ahead", () => {
  const s = ground();
  (s.payload.progress as Record<string, unknown>).distanceToNextManeuver = 1200;
  expect(projectSurface(s, now)?.detail).toBe("1.2 km, 5 min");
});
it("honors imperial units and German copy", () => {
  const s = ground();
  s.locale = "de";
  s.units = "imperial";
  // The phone banner's rule: feet below a mile, no thousands separator.
  expect(projectSurface(s, now)?.detail).toContain("3937 ft");
  s.payload.weakGps = true;
  expect(projectSurface(s, now)?.instruction).toMatch(/GPS/);
});
it("formats German distance decimals and duration units", () => {
  const s = ground();
  s.locale = "de";
  expect(projectSurface(s, now)?.detail).toContain("1,2 km");
  expect(projectSurface(s, now)?.detail).toContain("5 Min.");
});
it.each([
  ["walking", 0, "Walk to Hauptbahnhof"],
  ["waiting-to-board", 1, "Board at Hauptbahnhof"],
  ["riding", 1, "Get off at Messe"],
] as const)(
  "shows %s guidance with its event time until the position is outdated",
  (phase, legIndex, instruction) => {
    const s = transitSessionFixture();
    s.payload.tickState.phase = phase;
    s.payload.tickState.currentLegIndex = legIndex;
    s.lastAcceptedFix = { coords: [1, 2], accuracy: 5, timestampMs: now - 10_000 };
    const itinerary = transitItineraryFixture();
    s.payload.startPackage.itinerary = itinerary;
    const leg = nth(itinerary.legs, legIndex);
    const eventAt = now + 40_000;
    if (phase === "waiting-to-board") leg.startTime = new Date(eventAt).toISOString();
    else leg.endTime = new Date(eventAt).toISOString();
    const p = requireProjection(s);
    expect(p.status).toBe("active");
    expect(p.instruction).toBe(instruction);
    expect(p.eventAtMs).toBe(eventAt);
    expect(p.staleAtMs).toBe(eventAt);
    expect(p.observedAtMs).toBe(now - 10_000);
    leg.endTime = leg.startTime = new Date(now + 90_000).toISOString();
    expect(projectSurface(s, now)?.staleAtMs).toBe(now + 50_000);
    s.lastAcceptedFix.timestampMs = now - 60_001;
    expect(projectSurface(s, now)?.status).toBe("stale");
    expect(projectSurface(s, now)?.eventAtMs).toBeNull();
    s.payload.confidence = "stale";
    s.lastAcceptedFix.timestampMs = now;
    expect(projectSurface(s, now)?.instruction).toContain("outdated");
  },
);
it.each([
  ["walking", 0, "Stop skipped: Hauptbahnhof"],
  ["waiting-to-board", 0, "Stop skipped: Hauptbahnhof"],
  ["waiting-to-board", -1, "Stop skipped: Messe"],
  ["riding", -1, "Stop skipped: Messe"],
] as const)(
  "withdraws %s guidance and its countdown for skipped stop %i",
  (phase, stopIndex, instruction) => {
    const s = transitSessionFixture();
    const itinerary = transitItineraryFixture();
    const ride = nth(itinerary.legs, 1);
    ride.startTime = ride.endTime = new Date(now + 40_000).toISOString();
    s.payload.startPackage.itinerary = itinerary;
    s.payload.tickState.currentLegIndex = phase === "walking" ? 0 : 1;
    s.payload.tickState.phase = phase;
    s.lastAcceptedFix = { coords: [1, 2], accuracy: 5, timestampMs: now };
    nth(nth(s.payload.startPackage.captures, 0).stops, stopIndex).canceled = true;
    expect(requireProjection(s)).toMatchObject({ instruction, eventAtMs: null, detail: "" });

    Object.assign(ride, { cancelled: true });
    expect(requireProjection(s)).toMatchObject({
      instruction: "Service canceled",
      eventAtMs: null,
      detail: "",
    });
  },
);
it("bounds feed text in UTF-16 without splitting an astral character", () => {
  expect(surfaceText("😀".repeat(160))).toBe("😀".repeat(80));
  expect(surfaceText(`${"a".repeat(159)}😀`)).toBe("a".repeat(159));
});
it("does not renew freshness from a coasted fix or a new publication timestamp", () => {
  const s = ground();
  if (!s.lastAcceptedFix) throw new Error("fixture needs a fix");
  s.lastAcceptedFix.coasted = true;
  expect(projectSurface(s, now)?.status).toBe("stale");
  s.lastAcceptedFix.coasted = false;
  s.lastAcceptedFix.timestampMs = now - 70_000;
  expect(projectSurface(s, now)?.status).toBe("stale");
});
it("rejects preparing, expired and absent authority but preserves reversible arrival", () => {
  expect(projectSurface(null, now)).toBeNull();
  expect(projectSurface(groundSessionFixture(), now)).toBeNull();
  expect(projectSurface({ ...ground(), expiresAtMs: now }, now)).toBeNull();
  expect(projectSurface({ ...ground(), status: "arrived" }, now)?.status).toBe("arrived");
});
it("withdraws the final walk countdown after getting off elsewhere and repairing the route", () => {
  const s = transitSessionFixture();
  const itinerary = transitItineraryFixture();
  const walk = nth(itinerary.legs, 2);
  walk.startTime = new Date(now).toISOString();
  walk.endTime = itinerary.endTime = new Date(now + 300_000).toISOString();
  s.payload.startPackage.itinerary = itinerary;
  const tick = s.payload.tickState;
  tick.phase = "walking";
  tick.currentLegIndex = 2;
  s.lastAcceptedFix = { coords: [1, 2], accuracy: 5, timestampMs: now };
  expect(requireProjection(s).eventAtMs).toBe(now + 300_000);
  tick.offPlan = true;
  expect(requireProjection(s).eventAtMs).toBeNull();
  tick.offPlan = false;
  tick.walkRevision = 1;
  tick.repairedWalkLegIndex = 0;
  walk.durationSeconds = 240;
  expect(requireProjection(s).eventAtMs).toBe(now + 300_000);
  tick.repairedWalkLegIndex = 2;
  walk.durationSeconds = 2400;
  expect(requireProjection(s).eventAtMs).toBeNull();
});

it("projects transit phases without rotating credentials or coordinates", () => {
  const s = transitSessionFixture();
  s.payload.tickState.currentLegIndex = 1;
  s.payload.tickState.phase = "riding";
  s.lastAcceptedFix = { coords: [1, 2], accuracy: 5, timestampMs: now };
  const p = requireProjection(s);
  expect(p.instruction).toContain("Messe");
  expect(p.title).toContain("S1");
  expect(JSON.stringify(p)).not.toContain(FIXTURE_TOKEN);
  expect(JSON.stringify(p)).not.toMatch(/refreshToken|geometry|coords/);
});
it.each([
  [1, 3],
  [2, 2],
  [3, 1],
])("counts the next captured stop %i among the %i stops remaining", (cursor, remaining) => {
  const s = transitSessionFixture();
  s.payload.tickState.currentLegIndex = 1;
  s.payload.tickState.phase = "riding";
  s.payload.tickState.stopCursor = cursor;
  s.lastAcceptedFix = { coords: [8.68, 50.11], accuracy: 5, timestampMs: now };
  expect(projectSurface(s, now)?.detail).toBe(`${remaining} stops remaining`);
});
it("asks to stay on board where the vehicle continues as the next ride", () => {
  const s = transitSessionFixture();
  s.payload.tickState.currentLegIndex = 1;
  s.payload.tickState.phase = "riding";
  s.lastAcceptedFix = { coords: [8.68, 50.11], accuracy: 5, timestampMs: now };
  const itinerary = transitItineraryFixture();
  const onward = { ...nth(itinerary.legs, 1), interlineWithPrevious: true };
  s.payload.startPackage.itinerary = {
    ...itinerary,
    legs: [...itinerary.legs.slice(0, 2), onward],
  };
  expect(projectSurface(s, now)?.instruction).toBe("Stay on board at Messe");
  Object.assign(onward, { intermodal: { transferType: "changeWithinVehicle" } });
  expect(projectSurface(s, now)?.instruction).toBe("Check your train section at Messe");
  s.locale = "de";
  expect(projectSurface(s, now)?.instruction).toBe("Prüfe deinen Zugteil in Messe");
});
it("bounds untrusted feed text and ignores impossible progress", () => {
  const s = ground();
  nth(s.payload.startPackage.route.steps, 0).instruction = `\n${"ä".repeat(400)}\u0000`;
  s.payload.progress = {
    currentStepIndex: Infinity,
    distanceRemaining: -1,
    durationRemaining: NaN,
  };
  const p = requireProjection(s);
  expect(p.instruction.length).toBeLessThanOrEqual(160);
  expect(p.instruction).not.toContain(String.fromCharCode(0));
  expect(p.instruction).not.toContain("\n");
  expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThan(3000);
});
it("shows the upcoming maneuver rather than the maneuver already performed", () => {
  const s = ground();
  s.payload.startPackage.route.steps.push({
    ...s.payload.startPackage.route.steps[0],
    instruction: "Turn right into Example Street",
  });
  expect(projectSurface(s, now)?.instruction).toBe("Turn right into Example Street");
});
it("asks for an update when the server refused a reroute for this build", () => {
  const s = ground();
  s.payload.offRoute = true;
  s.payload.reroute = { status: "failed", attempts: 5, lastFailureCode: "update-required" };
  const p = requireProjection(s);
  expect(p.instruction).toBe("Update the app or server to reroute");
  expect(p.compactText).toBe("Update needed");
  expect(p.detail).toBe("");
  s.locale = "de";
  expect(requireProjection(s).instruction).toContain("App oder Server");
});
it("plans no new route for whoever leaves a track", () => {
  const s = ground();
  s.payload.offRoute = true;
  expect(projectSurface(s, now)?.instruction).toBe("Rerouting");
  s.payload.startPackage.followsTrack = true;
  expect(projectSurface(s, now)).toMatchObject({
    instruction: "Off the track",
    compactText: "Off the track",
  });
});
it("asks for an update when the server refused live transit updates", () => {
  const s = transitSessionFixture();
  s.payload.tickState.currentLegIndex = 1;
  s.payload.tickState.phase = "riding";
  s.lastAcceptedFix = { coords: [8.68, 50.11], accuracy: 5, timestampMs: now };
  s.payload.refresh = { status: "broken", generation: 1, attempts: 0, updateRequired: true };
  expect(projectSurface(s, now)?.detail).toBe("Update the app or server for live times");
});
it("asks for an update when the server refused the progress of a shared trip", () => {
  const s = ground();
  const { compactText } = requireProjection(s);
  s.sharing = { publishKey: "key", token: "link", ownerId: "me", updateRequired: true };
  // The next turn stays, and how far away it is.
  expect(requireProjection(s).detail).toBe(
    `${compactText}, Update the app or server to share your arrival`,
  );
  s.locale = "de";
  expect(requireProjection(s).detail).toContain("App oder Server");
  // Also when only the end is ahead, which is as far away as the whole rest of the way.
  (s.payload.progress as Record<string, unknown>).distanceToNextManeuver = 1200;
  expect(requireProjection(s).detail).toMatch(/^1,2 km, .*App oder Server/);
});
it("hides outdated remaining-distance and ETA while rerouting or GPS is weak", () => {
  const s = ground();
  s.payload.offRoute = true;
  expect(projectSurface(s, now)?.detail).toBe("");
  s.payload.offRoute = false;
  s.payload.weakGps = true;
  expect(projectSurface(s, now)?.detail).toBe("");
});
