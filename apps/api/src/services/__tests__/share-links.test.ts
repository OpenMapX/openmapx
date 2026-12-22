import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  generateShareToken,
  hashShareToken,
  isExpired,
  listSnapshotFrom,
  parseStoredListSnapshot,
  parseStoredSnapshot,
  routeShareLabel,
  SHARE_SNAPSHOT_VERSION,
  SHARE_TOKEN_PATTERN,
  toOwnerShare,
  toPublicListShare,
  toPublicRouteShare,
  validateRouteShare,
} from "../share-links";

const ROUTE = {
  version: 2 as const,
  waypoints: [
    { lat: 52.52, lng: 13.405, label: "Berlin" },
    { lat: 53.55, lng: 9.99, label: "Hamburg" },
  ],
  mode: "driving" as const,
  avoidTolls: true,
};

describe("share tokens", () => {
  it("generates 43-char base64url tokens that match the route pattern", () => {
    const token = generateShareToken();
    expect(token).toHaveLength(43);
    expect(new RegExp(SHARE_TOKEN_PATTERN).test(token)).toBe(true);
  });

  it("generates distinct tokens", () => {
    expect(generateShareToken()).not.toEqual(generateShareToken());
  });

  it("hashes with sha256/base64url and never returns the input", () => {
    const token = generateShareToken();
    const expected = createHash("sha256").update(token, "utf8").digest("base64url");
    expect(hashShareToken(token)).toEqual(expected);
    expect(hashShareToken(token)).not.toEqual(token);
  });
});

describe("isExpired", () => {
  const now = new Date("2026-08-31T12:00:00Z");
  it("null expiry never expires", () => {
    expect(isExpired({ expiresAt: null }, now)).toBe(false);
  });
  it("future expiry is not expired, past is", () => {
    expect(isExpired({ expiresAt: new Date("2026-09-01T00:00:00Z") }, now)).toBe(false);
    expect(isExpired({ expiresAt: new Date("2026-08-31T11:59:59Z") }, now)).toBe(true);
  });
});

describe("validateRouteShare", () => {
  it("accepts only the versioned payload without extra fields", () => {
    expect(validateRouteShare(ROUTE)).toEqual(ROUTE);
    expect(validateRouteShare({ ...ROUTE, extra: "nope" })).toBeNull();
    expect(validateRouteShare({ ...ROUTE, version: undefined })).toBeNull();
  });
  it.each([
    ["too few waypoints", { ...ROUTE, waypoints: [ROUTE.waypoints[0]] }],
    ["too many waypoints", { ...ROUTE, waypoints: Array(11).fill(ROUTE.waypoints[0]) }],
    [
      "out-of-range lat",
      {
        ...ROUTE,
        waypoints: [
          { lat: 91, lng: 0 },
          { lat: 0, lng: 0 },
        ],
      },
    ],
    [
      "out-of-range lng",
      {
        ...ROUTE,
        waypoints: [
          { lat: 0, lng: 181 },
          { lat: 0, lng: 0 },
        ],
      },
    ],
    ["bad mode", { ...ROUTE, mode: "flying" }],
    [
      "oversized label",
      {
        ...ROUTE,
        waypoints: [
          { lat: 0, lng: 0, label: "x".repeat(201) },
          { lat: 1, lng: 1 },
        ],
      },
    ],
    ["not an object", "route"],
  ])("rejects %s", (_name, input) => {
    expect(validateRouteShare(input)).toBeNull();
  });
});

describe("routeShareLabel", () => {
  it("uses coordinates to avoid persisting labels without their evidence", () => {
    expect(routeShareLabel(ROUTE)).toBe("52.5200, 13.4050 → 53.5500, 9.9900");
  });
  it("falls back to rounded coordinates when labels are missing", () => {
    const label = routeShareLabel({
      waypoints: [
        { lat: 52.520008, lng: 13.404954 },
        { lat: 53.550341, lng: 9.992196 },
      ],
      mode: "walking",
      version: 2,
    });
    expect(label).toBe("52.5200, 13.4050 → 53.5503, 9.9922");
  });
});

describe("list snapshot + public projections", () => {
  const dbPlace = {
    id: "place-1",
    listId: "0193e4a0-0000-7000-8000-000000000001",
    name: "Cafe",
    address: "Street 1",
    lat: 52.5,
    lng: 13.4,
    placeId: "osm:node/123",
    note: "good",
    sortOrder: 0,
    createdAt: new Date(),
  };

  it.each(["live", "snapshot"] as const)("round-trips durable identities in a %s share", (mode) => {
    const ids = { osm: "node/123", overture: "00000000-0000-4000-8000-000000000001" };
    const snapshot = listSnapshotFrom({ name: "Dinner", icon: null }, [{ ...dbPlace, ids }]);
    const stored = parseStoredListSnapshot(JSON.parse(JSON.stringify(snapshot)));
    if (!stored) throw new Error("Missing snapshot");
    expect(toPublicListShare(mode, stored).places[0]).toMatchObject({
      ids,
      placeId: dbPlace.placeId,
    });
    expect(
      parseStoredListSnapshot({ ...stored, places: [{ ...dbPlace, ids: { saved: "internal" } }] }),
    ).toBeNull();
  });
  it("snapshot keeps only public place fields — no database ids", () => {
    const snap = listSnapshotFrom({ name: "$favorites", icon: "heart" }, [dbPlace]);
    if (!snap) throw new Error("Snapshot rejected");
    expect(snap.places[0]).toEqual({
      name: "Cafe",
      address: "Street 1",
      lat: 52.5,
      lng: 13.4,
      placeId: "osm:node/123",
    });
    expect(JSON.stringify(snap)).not.toMatch(
      /place-1|0193e4a0-0000-7000-8000-000000000001|sortOrder|createdAt/,
    );
  });

  it("parseStoredListSnapshot rejects malformed values", () => {
    expect(parseStoredListSnapshot(null)).toBeNull();
    expect(parseStoredListSnapshot({ name: 1, icon: null, places: [] })).toBeNull();
    expect(parseStoredListSnapshot({ name: "x", icon: null, places: [{ lat: 1 }] })).toBeNull();
  });

  it("toPublicListShare / toPublicRouteShare carry the discriminant", () => {
    const snap = listSnapshotFrom({ name: "Trip", icon: null }, []);
    if (!snap) throw new Error("Snapshot rejected");
    expect(toPublicListShare("live", snap)).toEqual({
      type: "list",
      mode: "live",
      name: "Trip",
      icon: null,
      places: [],
    });
    expect(toPublicRouteShare(ROUTE)).toEqual({ type: "route", mode: "snapshot", route: ROUTE });
  });
});

describe("toOwnerShare", () => {
  it("copies fields explicitly with ISO timestamps and no tokenHash/snapshot", () => {
    const row = {
      id: "0193e4a0-0000-7000-8000-000000000701",
      userId: "user-1",
      tokenHash: "HASH",
      targetType: "list",
      targetId: "0193e4a0-0000-7000-8000-000000000001",
      mode: "live",
      label: "Trip",
      snapshot: null,
      createdAt: new Date("2026-08-30T10:00:00Z"),
      updatedAt: new Date("2026-08-30T10:00:00Z"),
      expiresAt: null,
    };
    const owner = toOwnerShare(row);
    expect(owner).toEqual({
      id: "0193e4a0-0000-7000-8000-000000000701",
      targetType: "list",
      targetId: "0193e4a0-0000-7000-8000-000000000001",
      mode: "live",
      label: "Trip",
      createdAt: "2026-08-30T10:00:00.000Z",
      updatedAt: "2026-08-30T10:00:00.000Z",
      expiresAt: null,
    });
    expect(JSON.stringify(owner)).not.toMatch(/HASH|user-1|snapshot/);
    const route = { ...row, targetType: "route", targetId: null, mode: "snapshot" };
    expect(toOwnerShare({ ...route, label: "Provider text" }).label).toBe("");
    expect(toOwnerShare({ ...route, label: routeShareLabel(ROUTE) }).label).toBe(
      routeShareLabel(ROUTE),
    );
  });
});

describe("validateRouteShare with per-waypoint schedules", () => {
  it("accepts an aligned schedules array", () => {
    const parsed = validateRouteShare({
      ...ROUTE,
      schedules: [
        null,
        { arriveBy: "2026-09-01T14:00", dwellSeconds: 1800, timeZone: "Europe/Berlin" },
      ],
    });
    expect(parsed?.schedules).toEqual([
      null,
      { arriveBy: "2026-09-01T14:00", dwellSeconds: 1800, timeZone: "Europe/Berlin" },
    ]);
  });

  it("omits the schedules entirely when every entry is unconstrained", () => {
    const parsed = validateRouteShare({ ...ROUTE, schedules: [null, null] });
    expect(parsed?.schedules).toBeUndefined();
  });

  it("rejects a schedules array that does not align with the waypoints", () => {
    expect(validateRouteShare({ ...ROUTE, schedules: [null] })).toBeNull();
  });

  it("rejects a malformed wall clock", () => {
    expect(
      validateRouteShare({ ...ROUTE, schedules: [null, { arriveBy: "tomorrow" }] }),
    ).toBeNull();
  });

  it("rejects an unrecognized time zone", () => {
    expect(
      validateRouteShare({ ...ROUTE, schedules: [null, { timeZone: "Not/AZone" }] }),
    ).toBeNull();
  });

  it("rejects an out-of-range or fractional dwell", () => {
    expect(
      validateRouteShare({ ...ROUTE, schedules: [null, { dwellSeconds: 100_000 }] }),
    ).toBeNull();
    expect(validateRouteShare({ ...ROUTE, schedules: [null, { dwellSeconds: 90.5 }] })).toBeNull();
    expect(validateRouteShare({ ...ROUTE, schedules: [null, { dwellSeconds: -1 }] })).toBeNull();
  });

  it("rejects an unknown schedule field", () => {
    expect(validateRouteShare({ ...ROUTE, schedules: [null, { leaveWhenever: true }] })).toBeNull();
  });
});

describe("parseStoredSnapshot", () => {
  const list = { name: "Trip", icon: null, places: [] };

  it("selects the parser by target type at the current version", () => {
    expect(parseStoredSnapshot("route", SHARE_SNAPSHOT_VERSION, ROUTE)).toEqual({
      targetType: "route",
      route: validateRouteShare(ROUTE),
    });
    expect(parseStoredSnapshot("list", SHARE_SNAPSHOT_VERSION, list)).toEqual({
      targetType: "list",
      list,
    });
  });

  it("reads a snapshot of an unknown version or target type as unavailable", () => {
    expect(parseStoredSnapshot("route", 2, ROUTE)).toBeNull();
    expect(parseStoredSnapshot("route", null, ROUTE)).toBeNull();
    expect(parseStoredSnapshot("list", SHARE_SNAPSHOT_VERSION, ROUTE)).toBeNull();
    expect(parseStoredSnapshot("place", SHARE_SNAPSHOT_VERSION, list)).toBeNull();
  });
});

it("retains cloned per-field acquisition receipts through snapshot and public parsing", () => {
  const receipt = {
    sourceId: "provider",
    name: "Original publisher",
    attributionText: "Original notice",
  };
  const fieldContributors = { name: [receipt], address: [], lat: [receipt], lng: [receipt] };
  const snapshot = listSnapshotFrom({ name: "Trip", icon: null }, [
    {
      name: "Original place",
      address: "Original address",
      lat: 50,
      lng: 8,
      note: "My note",
      placeId: "osm:node:1",
      fieldContributors,
    },
  ]);
  if (!snapshot) throw new Error("Snapshot rejected");
  const parsed = parseStoredListSnapshot(JSON.parse(JSON.stringify(snapshot)));
  expect(parsed?.places[0]?.fieldContributors).toEqual(fieldContributors);
  if (!parsed) throw new Error("Snapshot rejected");
  expect(toPublicListShare("snapshot", parsed).places[0]?.fieldContributors).toEqual(
    fieldContributors,
  );
  receipt.attributionText = "Changed catalogue";
  expect(snapshot.places[0]?.fieldContributors?.name?.[0]?.attributionText).toBe("Original notice");
});
