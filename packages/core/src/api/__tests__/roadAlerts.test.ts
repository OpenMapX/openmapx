import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cumulativeDistances } from "../../navigation/deadReckon";
import { projectRoadAlertsOntoRoute } from "../../navigation/roadAlertProjection";
import type { LngLat } from "../../types/geometry";
import { configureApiClient } from "../client";
import { fetchRoadAlerts } from "../roadAlerts";

const BBOX = { south: 51.2, west: 6.6, north: 51.3, east: 6.7 };

function respond(body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
    ),
  );
}

beforeEach(() => {
  configureApiClient({ baseUrl: "http://api.test", credentials: "omit" });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchRoadAlerts", () => {
  it("leaves out an alert without an id", async () => {
    respond({ alerts: [{ type: "stop", lat: 51.2, lng: 6.61, roads: [] }] });
    await expect(fetchRoadAlerts(BBOX)).resolves.toEqual([]);
  });

  it("passes the alerts' roads through", async () => {
    const roads = [
      {
        wayId: 1,
        line: [
          [6.6, 51.2],
          [6.61, 51.2],
        ],
        anchorIndex: 1,
        forward: true,
        backward: false,
      },
    ];
    respond({ alerts: [{ id: "stop:1", type: "stop", lat: 51.2, lng: 6.61, roads }] });
    await expect(fetchRoadAlerts(BBOX)).resolves.toEqual([
      { id: "stop:1", type: "stop", lat: 51.2, lng: 6.61, roads },
    ]);
  });

  it.each([
    { contributors: [{ sourceId: "overpass-kumi", name: "Overpass Kumi" }] },
    { contributors: [] },
  ])(
    "preserves the receipt $contributors on each fetched and projected alert",
    async ({ contributors }) => {
      const line: LngLat[] = [
        [6.6, 51.2],
        [6.61, 51.2],
        [6.62, 51.2],
      ];
      const alerts = [1, 2].map((anchorIndex) => ({
        id: `stop:${anchorIndex}`,
        type: "stop",
        lat: 51.2,
        lng: line[anchorIndex]?.[0],
        roads: [{ wayId: 1, line, anchorIndex, forward: true, backward: false }],
      }));
      respond({ alerts, contributors });
      const raw = (await fetchRoadAlerts(BBOX)) ?? [];
      expect(raw.map((alert) => alert.contributors)).toEqual([contributors, contributors]);
      const projected = projectRoadAlertsOntoRoute(raw, line, cumulativeDistances(line), {
        fromMeters: 0,
        toMeters: 2000,
      });
      expect(projected.map((alert) => alert.contributors)).toEqual([contributors, contributors]);
    },
  );

  it("gives an alert without road information no roads", async () => {
    // An answer cached before the server described each alert's roads.
    respond({ alerts: [{ id: "stop:1", type: "stop", lat: 51.2, lng: 6.61 }] });
    await expect(fetchRoadAlerts(BBOX)).resolves.toEqual([
      { id: "stop:1", type: "stop", lat: 51.2, lng: 6.61, roads: [] },
    ]);
  });

  it("answers null when the request fails, which is not the same as no alert", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 502 })),
    );
    await expect(fetchRoadAlerts(BBOX)).resolves.toBeNull();
  });
});
