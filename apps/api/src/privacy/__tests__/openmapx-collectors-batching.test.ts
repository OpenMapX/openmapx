import { savedCreateJourneySchema } from "@openmapx/core/api-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { projectSubjectRecord, stableRecordId } from "../collectors.js";

type MockPlace = { id: string; name: string; lat: number; lng: number; entrance: boolean };

const mockState = vi.hoisted(() => ({
  osmUnavailable: false,
  osmIndex: new Map<string, MockPlace>(),
  loadFactsCalls: 0,
}));

vi.mock("../../integration-host", () => ({
  getAllIntegrations: () => [
    {
      id: "search-osm-aliases",
      enabled: true,
      manifest: { dataSources: [{ sourceId: "openstreetmap" }, { sourceId: "osm" }] },
    },
  ],
}));

vi.mock("../../services/data-use-policy", () => ({
  getGatedSourceIdsSync: () => new Set<string>(),
}));

vi.mock("../../db/index", () => ({
  db: {},
  sql: {},
  integrationSql: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?");
    if (query.includes("to_regclass")) return [{ installed: true }];
    if (mockState.osmUnavailable) return [];
    const keys = JSON.parse(String(values[0])) as Array<{ kind: string; num: string }>;
    const rows: Array<MockPlace | { id: null; name: null; lat: null; lng: null; entrance: null }> =
      [];
    for (const k of keys) {
      const hit = mockState.osmIndex.get(`osm:${k.kind}/${k.num}`);
      if (hit) rows.push(hit);
    }
    if (rows.length === 0) {
      return [{ id: null, name: null, lat: null, lng: null, entrance: null }];
    }
    return rows;
  },
}));

vi.mock("../../services/destination-projection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/destination-projection")>();
  return {
    ...actual,
    loadDestinationFacts: vi.fn((...args: Parameters<typeof actual.loadDestinationFacts>) => {
      mockState.loadFactsCalls += 1;
      return actual.loadDestinationFacts(...args);
    }),
  };
});

import { loadDestinationFacts, projectJourney } from "../../services/destination-projection.js";
import {
  listSnapshotFrom,
  projectPublicList,
  projectPublicSnapshot,
  routeShareLabel,
  SHARE_SNAPSHOT_VERSION,
  validateRouteShare,
} from "../../services/share-links.js";
import { streamOpenMapxRegistrationRecords } from "../openmapx-collectors.js";

function makeWaypoint(index: number) {
  const nodeId = 500_000 + index;
  const lat = 52.5 + (index % 40) * 0.001;
  const lng = 13.4 + (index % 40) * 0.001;
  const name = `Stop ${index}`;
  const entrance = index % 3 === 0;
  mockState.osmIndex.set(`osm:node/${nodeId}`, {
    id: `osm:node/${nodeId}`,
    name,
    lat,
    lng,
    entrance,
  });
  return {
    lat,
    lng,
    label: index % 4 === 0 ? `Mismatched ${index}` : name,
    place: {
      placeId: `osm:node/${nodeId}`,
      ids: { osm: `node/${nodeId}` },
      ...(entrance ? { routingEntrance: [lng, lat] as [number, number] } : {}),
    },
  };
}

function makeDatabase(rows: Record<string, unknown>[]) {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: async () => rows,
        }),
      }),
    }),
  } as never;
}

describe("OpenMapX privacy export page-batched destination facts", () => {
  beforeEach(() => {
    mockState.osmUnavailable = false;
    mockState.osmIndex.clear();
    mockState.loadFactsCalls = 0;
    vi.mocked(loadDestinationFacts).mockClear();
  });

  it("batches saved-journeys destination facts per 256-row page with exact single-row parity", async () => {
    const base = new Date("2026-01-01T00:00:00Z").getTime();
    const rows = Array.from({ length: 300 }, (_, i) => {
      const ts = new Date(base + i * 1000);
      if (i % 10 === 0) {
        return {
          id: `journey-${String(i).padStart(3, "0")}`,
          name: `Unsupported ${i}`,
          intent: { version: 99, unsupported: i },
          createdAt: ts,
          updatedAt: ts,
        };
      }
      return {
        id: `journey-${String(i).padStart(3, "0")}`,
        name: `Trip ${i}`,
        intent: {
          version: 2,
          mode: i % 2 === 0 ? "driving" : "cycling",
          waypoints: [makeWaypoint(i * 2), makeWaypoint(i * 2 + 1)],
        },
        createdAt: ts,
        updatedAt: ts,
      };
    });

    const batched = [];
    for await (const record of streamOpenMapxRegistrationRecords("saved-journeys", {
      userId: "u1",
      cutoffAt: new Date("2026-12-31T00:00:00Z"),
      database: makeDatabase(rows),
    })) {
      batched.push(record);
    }

    // 300 rows span 2 pages (256 + 44) => at most 2 loadDestinationFacts calls
    expect(mockState.loadFactsCalls).toBe(2);
    expect(batched).toHaveLength(300);

    // Compare bit-for-bit against single-row projection
    const singleRowExpected = [];
    for (const row of rows) {
      const intent = savedCreateJourneySchema.shape.intent.safeParse(row.intent);
      const mapped = intent.success
        ? {
            ...row,
            intent: projectJourney(
              intent.data,
              await loadDestinationFacts([intent.data]),
              "private",
            ),
          }
        : row;
      singleRowExpected.push(projectSubjectRecord("saved-content", mapped, true));
    }

    expect(batched).toEqual(singleRowExpected);
  });

  it("preserves exact fail-safe parity for saved-journeys when osm_search is unavailable (local === null)", async () => {
    mockState.osmUnavailable = true;
    const base = new Date("2026-01-01T00:00:00Z").getTime();
    const rows = Array.from({ length: 300 }, (_, i) => {
      const ts = new Date(base + i * 1000);
      return {
        id: `journey-degraded-${String(i).padStart(3, "0")}`,
        name: `Trip ${i}`,
        intent: {
          version: 2,
          mode: "walking",
          waypoints: [makeWaypoint(i * 2), makeWaypoint(i * 2 + 1)],
        },
        createdAt: ts,
        updatedAt: ts,
      };
    });

    const batched = [];
    for await (const record of streamOpenMapxRegistrationRecords("saved-journeys", {
      userId: "u1",
      cutoffAt: new Date("2026-12-31T00:00:00Z"),
      database: makeDatabase(rows),
    })) {
      batched.push(record);
    }

    expect(mockState.loadFactsCalls).toBe(2);
    expect(batched).toHaveLength(300);

    const singleRowExpected = [];
    for (const row of rows) {
      const parsed = savedCreateJourneySchema.shape.intent.parse(row.intent);
      const facts = await loadDestinationFacts([parsed]);
      expect(facts.local).toBeNull();
      singleRowExpected.push(
        projectSubjectRecord(
          "saved-content",
          { ...row, intent: projectJourney(parsed, facts, "private") },
          true,
        ),
      );
    }

    expect(batched).toEqual(singleRowExpected);
  });

  it("looks up share-links destination facts once per kind for mixed route/list/invalid snapshots with exact parity", async () => {
    const base = new Date("2026-02-01T00:00:00Z").getTime();
    const rows = Array.from({ length: 300 }, (_, i) => {
      const ts = new Date(base + i * 1000);
      if (i % 6 === 0) {
        return {
          id: `share-invalid-${String(i).padStart(3, "0")}`,
          targetType: i % 12 === 0 ? "route" : "list",
          targetId: i % 12 === 0 ? null : `foreign-${i}`,
          mode: "snapshot",
          label: `Broken ${i}`,
          snapshot: { invalid: true },
          snapshotVersion: i % 18 === 0 ? 99 : SHARE_SNAPSHOT_VERSION,
          createdAt: ts,
          updatedAt: ts,
          expiresAt: null,
        };
      }
      if (i % 2 === 0) {
        const route = validateRouteShare({
          version: 2,
          mode: "driving",
          waypoints: [makeWaypoint(20_000 + i * 2), makeWaypoint(20_000 + i * 2 + 1)],
        });
        return {
          id: `share-route-${String(i).padStart(3, "0")}`,
          targetType: "route",
          targetId: null,
          mode: "snapshot",
          label: `Raw route label ${i}`,
          snapshot: route,
          snapshotVersion: SHARE_SNAPSHOT_VERSION,
          createdAt: ts,
          updatedAt: ts,
          expiresAt: null,
        };
      }
      const list = listSnapshotFrom({ name: `List ${i}`, icon: "star" }, [
        {
          name: `Cafe ${i}`,
          address: `Lane ${i}`,
          lat: 52.52,
          lng: 13.405,
          note: "Secret note",
          placeId: `osm:node/${30_000 + i}`,
          fieldContributors: {
            name: [{ sourceId: "openstreetmap", name: "OpenStreetMap" }],
            address: [{ sourceId: "openstreetmap", name: "OpenStreetMap" }],
          },
        },
      ]);
      return {
        id: `share-list-${String(i).padStart(3, "0")}`,
        targetType: "list",
        targetId: `list-id-${i}`,
        mode: "snapshot",
        label: `List ${i}`,
        snapshot: list,
        snapshotVersion: SHARE_SNAPSHOT_VERSION,
        createdAt: ts,
        updatedAt: ts,
        expiresAt: null,
      };
    });

    const batched = [];
    for await (const record of streamOpenMapxRegistrationRecords("share-links", {
      userId: "u1",
      cutoffAt: new Date("2026-12-31T00:00:00Z"),
      database: makeDatabase(rows),
    })) {
      batched.push(record);
    }

    // Once for the lists and once for the routes
    expect(mockState.loadFactsCalls).toBe(2);
    // Every link, and the one place of each of the 150 lists
    expect(batched).toHaveLength(450);

    // Compare bit-for-bit against single-row projectPublicSnapshot
    const policyCodes = ["share-token-redacted", "foreign-content-redacted"];
    const singleRowExpected: ReturnType<typeof projectSubjectRecord>[] = [];
    const routesExpected: typeof singleRowExpected = [];
    for (const { snapshot, targetId, ...row } of rows) {
      const projected = await projectPublicSnapshot(row.targetType, row.snapshotVersion, snapshot);
      const mapped = {
        ...row,
        ...(row.targetType === "route" && {
          label: projected?.targetType === "route" ? routeShareLabel(projected.route) : null,
        }),
        targetIdDigest:
          typeof targetId === "string" && targetId.length > 0
            ? stableRecordId("privacy-identifier", targetId)
            : null,
        snapshot:
          projected?.targetType === "route"
            ? projected.route
            : projected && { name: projected.list.name, icon: projected.list.icon, placeCount: 1 },
      };
      (projected?.targetType === "route" ? routesExpected : singleRowExpected).push(
        projectSubjectRecord("sharing", mapped, true, policyCodes),
      );
      if (projected?.targetType === "list")
        singleRowExpected.push(
          projectSubjectRecord(
            "sharing",
            { shareLinkId: row.id, position: 1, ...projected.list.places[0] },
            true,
            policyCodes,
          ),
        );
    }

    expect(batched).toEqual([...singleRowExpected, ...routesExpected]);
  });

  it("makes zero loadDestinationFacts calls for empty cursors and invalid-only pages", async () => {
    // 1. Empty saved-journeys and share-links
    for (const registrationId of ["saved-journeys", "share-links"] as const) {
      const records = [];
      for await (const record of streamOpenMapxRegistrationRecords(registrationId, {
        userId: "u1",
        cutoffAt: new Date("2026-12-31T00:00:00Z"),
        database: makeDatabase([]),
      })) {
        records.push(record);
      }
      expect(records).toEqual([]);
    }
    expect(mockState.loadFactsCalls).toBe(0);

    // 2. Invalid-only saved-journeys (300 rows across 2 pages)
    const invalidJourneys = Array.from({ length: 300 }, (_, i) => ({
      id: `bad-j-${i}`,
      name: `Bad ${i}`,
      intent: { version: 999 },
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    }));
    const journeyRecords = [];
    for await (const record of streamOpenMapxRegistrationRecords("saved-journeys", {
      userId: "u1",
      cutoffAt: new Date("2026-12-31T00:00:00Z"),
      database: makeDatabase(invalidJourneys),
    })) {
      journeyRecords.push(record);
    }
    expect(journeyRecords).toHaveLength(300);
    expect(mockState.loadFactsCalls).toBe(0);

    // 3. Invalid-only share-links (300 rows across 2 pages)
    const invalidShares = Array.from({ length: 300 }, (_, i) => ({
      id: `bad-s-${i}`,
      targetType: i % 2 === 0 ? "route" : "list",
      targetId: i % 2 === 0 ? null : `list-${i}`,
      mode: "snapshot",
      label: `Share ${i}`,
      snapshot: { corrupt: true },
      snapshotVersion: i % 3 === 0 ? 99 : SHARE_SNAPSHOT_VERSION,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      expiresAt: null,
    }));
    const shareRecords = [];
    for await (const record of streamOpenMapxRegistrationRecords("share-links", {
      userId: "u1",
      cutoffAt: new Date("2026-12-31T00:00:00Z"),
      database: makeDatabase(invalidShares),
    })) {
      shareRecords.push(record);
    }
    expect(shareRecords).toHaveLength(300);
    expect(shareRecords.every((r) => r.data.snapshot === null)).toBe(true);
    expect(mockState.loadFactsCalls).toBe(0);
  });

  it("supports optional preloaded facts in projectPublicSnapshot and projectPublicList with exact parity", async () => {
    const route = validateRouteShare({
      version: 2,
      mode: "cycling",
      waypoints: [makeWaypoint(40_000), makeWaypoint(40_001)],
    });
    const list = listSnapshotFrom({ name: "Weekend", icon: "map" }, [
      {
        name: "Park",
        address: "Greenway 1",
        lat: 52.52,
        lng: 13.405,
        note: "Note",
        placeId: "osm:node/40002",
        fieldContributors: {
          name: [{ sourceId: "openstreetmap", name: "OpenStreetMap" }],
          address: [{ sourceId: "openstreetmap", name: "OpenStreetMap" }],
        },
      },
    ]);
    if (!route || !list) throw new Error("Expected valid fixtures");

    const preloaded = await loadDestinationFacts([route]);
    mockState.loadFactsCalls = 0;

    const preloadedRoute = await projectPublicSnapshot(
      "route",
      SHARE_SNAPSHOT_VERSION,
      route,
      preloaded,
    );
    const preloadedListSnap = await projectPublicSnapshot(
      "list",
      SHARE_SNAPSHOT_VERSION,
      list,
      preloaded,
    );
    const preloadedList = await projectPublicList(list, preloaded);
    expect(mockState.loadFactsCalls).toBe(0);

    expect(preloadedRoute).toEqual(
      await projectPublicSnapshot("route", SHARE_SNAPSHOT_VERSION, route),
    );
    expect(preloadedListSnap).toEqual(
      await projectPublicSnapshot("list", SHARE_SNAPSHOT_VERSION, list),
    );
    expect(preloadedList).toEqual(await projectPublicList(list));
  });
});
