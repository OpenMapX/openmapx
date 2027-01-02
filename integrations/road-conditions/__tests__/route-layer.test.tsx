import { fetchRoadConditionsWithStatus, useNavigationStore } from "@openmapx/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { INTERACTIVE_LAYER_IDS } from "@/integration-api/map/interactiveLayers";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { act, createFakeMap, type FakeMap, nth, render, waitFor } from "@/test";
import { useRoadConditionsStore } from "../store";
import { effect, situation, text } from "./fixtures";

let fake: FakeMap;
let mockStyleVersion = 0;

const closure = { kind: "closure", type: "closure", severity: { label: "critical" as const } };
const works = { kind: "roadworks", type: "works", severity: { label: "moderate" as const } };

const events = [
  situation({
    id: "oc:1",
    source: "autobahn",
    ...closure,
    headline: text("Vollsperrung", "de"),
    geometry: {
      type: "LineString",
      coordinates: [
        [8, 50.004],
        [8, 50.006],
      ],
    },
  }),
];

// A stable ref object (not a fresh `{ current: ... }` literal per call),
// matching the real `MapContext`'s contract. Its `mapRef` comes from a single
// `useRef` in `MapProvider`, so the ref object itself never changes identity,
// only `.current` does. The fetch effect below lists `mapRef` in its own
// dependency array (needed to read `map.getZoom()`/attach a listener), so an
// unstable mock here would re-run that effect (and re-fire the fetch it
// guards) on every render.
const MAP_REF = {
  get current() {
    return fake.map;
  },
};
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef: MAP_REF, mapReady: true, styleVersion: mockStyleVersion }),
}));
// A value distinct from any plausible hardcoded zoom threshold (e.g. 10), so a
// passing `maxzoom` assertion actually proves the layer reads this hook rather
// than a literal that happens to coincide with it.
vi.mock("@/integration-api/overlay/overlayZoomGate", () => ({ useOverlayMinZoom: () => 7 }));
vi.mock("@/integration-api/overlay/useOverlayStoreState", () => ({
  useOverlayLayerVisible: () => true,
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/runtime/useDateTimeFormat", () => ({
  useDateTimeFormat: () => ({
    dateTime: (value: string | number | Date) => String(value),
    date: (value: string | number | Date) => String(value),
  }),
}));
// A stable object/array reference across calls, matching the real hook's
// contract (backed by TanStack Query's cache, which keeps `data` referentially
// stable until a genuine refetch lands). A fresh literal returned on every
// call would make `geometry` recompute on every render, re-running the fetch
// effect that many times too, which raced two different mocked responses in
// an earlier version of this suite.
const DRAWN_STATE = {
  routes: [
    {
      geometry: [
        [8, 50],
        [8, 50.01],
      ],
      distance: 1100,
      duration: 60,
    },
  ],
  activeRouteIndex: 0,
  mode: "driving",
  isEvMode: false,
  evStops: [],
  navigating: false,
};
vi.mock("@/integration-api/map/useDrawnDirectionsRoutes", () => ({
  useDrawnDirectionsRoutes: () => DRAWN_STATE,
}));
vi.mock("@openmapx/core", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return { ...original, fetchRoadConditionsWithStatus: vi.fn() };
});

function ok<T>(roadEvents: T) {
  return { ok: true as const, events: roadEvents };
}

const popupState = vi.hoisted(() => ({ html: "", removed: 0 }));
vi.mock("maplibre-gl", () => ({
  Popup: class FakePopup {
    setLngLat() {
      return this;
    }
    setHTML(html: string) {
      popupState.html = html;
      return this;
    }
    addTo() {
      return this;
    }
    remove() {
      popupState.removed++;
      return this;
    }
  },
}));

import { RouteConditionsLayer } from "../route-layer";

const fetchMock = vi.mocked(fetchRoadConditionsWithStatus);
const SOURCE = "omx-road-conditions-route";

function sourceFeatures(geometryType: GeoJSON.Geometry["type"]): GeoJSON.Feature[] {
  const data = fake.state.sources.get(SOURCE)?.data as GeoJSON.FeatureCollection | undefined;
  return (
    data?.features.filter((feature) => {
      if (geometryType === "LineString") {
        return (
          feature.geometry.type === "LineString" || feature.geometry.type === "MultiLineString"
        );
      }
      return feature.geometry.type === geometryType;
    }) ?? []
  );
}

beforeEach(() => {
  mockStyleVersion = 0;
  // Below the mocked minZoom (7) by default, so tests that don't care about
  // the zoom gate still see a fetch happen.
  fake = createFakeMap({ styleLoaded: true, zoom: 5 });
  fetchMock.mockClear();
  fetchMock.mockResolvedValue(ok(events));
  useRoadConditionsStore.setState({ routeFetchStatus: "idle" });
  popupState.html = "";
  popupState.removed = 0;
  useMapAttributionStore.setState({ byLayer: {} });
  INTERACTIVE_LAYER_IDS.delete("omx-road-conditions-route-markers");
  INTERACTIVE_LAYER_IDS.delete("omx-road-conditions-route-line");
});

describe("RouteConditionsLayer", () => {
  it.each([
    {
      contributors: [
        { sourceId: "old", name: "Captured publisher", attributionText: "Old required notice" },
      ],
    },
    { contributors: [] },
  ])(
    "preserves cached canonical receipts during style republishing: $contributors",
    async ({ contributors }) => {
      fetchMock.mockResolvedValue(ok([{ ...nth(events, 0), contributors }]));
      const view = render(<RouteConditionsLayer />);
      await waitFor(() => expect(sourceFeatures("LineString")).toHaveLength(1));
      expect(JSON.parse(nth(sourceFeatures("LineString"), 0).properties?._mapAttributions)).toEqual(
        contributors,
      );
      mockStyleVersion++;
      view.rerender(<RouteConditionsLayer />);
      await waitFor(() => expect(sourceFeatures("LineString")).toHaveLength(1));
      expect(JSON.parse(nth(sourceFeatures("LineString"), 0).properties?._mapAttributions)).toEqual(
        contributors,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      view.unmount();
    },
  );
  it("credits a visible route line when its marker is offscreen, only in the route zoom band", async () => {
    fetchMock.mockResolvedValue(
      ok([
        {
          ...nth(events, 0),
          attribution: { provider: "Route publisher", license: "CC0-1.0" },
        },
      ]),
    );
    const view = render(<RouteConditionsLayer />);
    await waitFor(() => expect(sourceFeatures("LineString")).toHaveLength(1));
    const line = nth(sourceFeatures("LineString"), 0);
    fake.setRenderedFeatures("omx-road-conditions-route-line", [
      {
        ...line,
        layer: { id: "omx-road-conditions-route-line", type: "line" },
        source: SOURCE,
      } as never,
    ]);
    act(() => {
      fake.emit("sourcedata", { sourceId: SOURCE });
      fake.emit("render");
      fake.emit("idle");
    });
    await waitFor(() =>
      expect(
        Object.values(useMapAttributionStore.getState().byLayer)
          .flat()
          .map((entry) => entry.fullHtml)
          .join(" "),
      ).toContain("Route publisher"),
    );
    fake.state.zoom = 7;
    act(() => {
      fake.emit("move");
      fake.emit("render");
    });
    await waitFor(() =>
      expect(
        Object.values(useMapAttributionStore.getState().byLayer)
          .flat()
          .map((entry) => entry.fullHtml),
      ).toEqual([]),
    );
    view.unmount();
  });
  it("replays route data received before the map sources become ready", async () => {
    fake = createFakeMap({ styleLoaded: false, zoom: 5 });
    const parsedStyle = fake.map.getStyle();
    vi.spyOn(fake.map, "getStyle").mockImplementation(() =>
      fake.state.styleLoaded ? parsedStyle : (undefined as never),
    );

    render(<RouteConditionsLayer />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fake.state.sources.has(SOURCE)).toBe(false);

    fake.state.styleLoaded = true;
    fake.emit("styledata");
    fake.emit("style.load");

    await waitFor(() => {
      expect(sourceFeatures("Point")).toHaveLength(1);
      expect(sourceFeatures("LineString")).toHaveLength(1);
    });
  });

  it("reads maxzoom from the overlay's min-zoom hook, not a hardcoded value", async () => {
    render(<RouteConditionsLayer />);
    await waitFor(() =>
      expect(fake.state.layers.has("omx-road-conditions-route-markers")).toBe(true),
    );
    expect(fake.state.layers.get("omx-road-conditions-route-markers")?.maxzoom).toBe(7);
    expect(fake.state.layers.get("omx-road-conditions-route-line")?.maxzoom).toBe(7);
  });

  it("uses the shared upcoming style for route markers and lines", async () => {
    fetchMock.mockResolvedValueOnce(
      ok([
        situation({
          id: "oc:future-route",
          source: "autobahn",
          ...works,
          headline: text("Roadworks"),
          temporality: "scheduled",
          validity: { status: "planned", start: "2099-08-03T00:00:00Z" },
          geometry: {
            type: "LineString",
            coordinates: [
              [8, 50.001],
              [8, 50.004],
            ],
          },
        }),
      ]),
    );

    render(<RouteConditionsLayer />);
    await waitFor(() => {
      expect(sourceFeatures("LineString")).toHaveLength(1);
    });

    const lineFeature = sourceFeatures("LineString")[0];
    const markerFeature = sourceFeatures("Point")[0];
    const linePaint = fake.state.layers.get("omx-road-conditions-route-line")?.paint as Record<
      string,
      unknown
    >;
    const markerPaint = fake.state.layers.get("omx-road-conditions-route-markers")?.paint as Record<
      string,
      unknown
    >;

    expect(lineFeature?.properties?.future).toBe(true);
    expect(markerFeature?.properties?.future).toBe(true);
    expect(linePaint["line-opacity"]).toEqual(["case", ["get", "future"], 0.45, 0.7]);
    expect(linePaint["line-dasharray"]).toEqual([
      "case",
      ["get", "future"],
      ["literal", [2, 1.5]],
      ["literal", [1]],
    ]);
    expect(markerPaint["icon-opacity"]).toEqual(["case", ["get", "future"], 0.55, 1]);
    expect(fake.state.layers.get("omx-road-conditions-route-markers")?.source).toBe(SOURCE);
    expect(fake.state.layers.get("omx-road-conditions-route-line")?.source).toBe(SOURCE);
    expect(fake.state.layers.get("omx-road-conditions-route-line")?.filter).toEqual([
      "match",
      ["geometry-type"],
      ["LineString", "MultiLineString"],
      true,
      false,
    ]);
  });

  it("collapses explicitly grouped route line records into one marker and one line", async () => {
    fetchMock.mockResolvedValueOnce(
      ok([
        situation({
          id: "oc:route-1",
          source: "autobahn",
          groupId: "works-42",
          ...works,
          headline: text("Roadworks"),
          geometry: {
            type: "LineString",
            coordinates: [
              [8, 50.001],
              [8, 50.004],
            ],
          },
        }),
        situation({
          id: "oc:route-2",
          source: "autobahn",
          groupId: "works-42",
          ...works,
          severity: { label: "major" },
          headline: text("Lane closure"),
          effects: [effect("w/lanes", "lane_restriction", { vehicleImpact: "lane_closed" })],
          geometry: {
            type: "LineString",
            coordinates: [
              [8, 50.004],
              [8, 50.007],
            ],
          },
        }),
      ]),
    );

    render(<RouteConditionsLayer />);
    await waitFor(() => {
      expect(sourceFeatures("Point")).toHaveLength(1);
      expect(sourceFeatures("LineString")).toHaveLength(1);
    });

    expect(sourceFeatures("Point")[0]?.properties?._displayId).toBe(
      "group:road-conditions-openconditions:autobahn:works-42",
    );
  });

  it("renders exact overlapping route groups once while retaining both display ids", async () => {
    const geometry = {
      type: "LineString" as const,
      coordinates: [
        [8, 50.001],
        [8, 50.004],
      ],
    };
    fetchMock.mockResolvedValueOnce(
      ok([
        situation({
          id: "oc:route-congestion",
          source: "autobahn",
          groupId: "congestion-group",
          kind: "congestion",
          type: "congestion",
          severity: { label: "moderate" },
          headline: text("Traffic congestion"),
          geometry,
        }),
        situation({
          id: "oc:route-roadworks",
          source: "autobahn",
          groupId: "roadworks-group",
          ...works,
          severity: { label: "minor" },
          headline: text("Road works"),
          geometry,
        }),
      ]),
    );

    render(<RouteConditionsLayer />);
    await waitFor(() => expect(sourceFeatures("LineString")).toHaveLength(1));

    expect(sourceFeatures("LineString")[0]?.properties?._displayIds).toEqual([
      "group:road-conditions-openconditions:autobahn:congestion-group",
      "group:road-conditions-openconditions:autobahn:roadworks-group",
    ]);
  });

  it("keeps unrelated route alerts distinct even when their geometry and date match", async () => {
    fetchMock.mockResolvedValueOnce(
      ok([
        situation({
          id: "oc:point-1",
          source: "autobahn",
          groupId: "works-a",
          ...works,
          headline: text("Roadworks"),
          geometry: { type: "Point", coordinates: [8, 50.004] },
          validity: { status: "active", start: "2026-08-03T00:00:00Z" },
        }),
        situation({
          id: "oc:point-2",
          source: "autobahn",
          groupId: "works-b",
          ...works,
          headline: text("Roadworks"),
          geometry: { type: "Point", coordinates: [8, 50.004] },
          validity: { status: "active", start: "2026-08-03T00:00:00Z" },
        }),
      ]),
    );

    render(<RouteConditionsLayer />);
    await waitFor(() => {
      expect(sourceFeatures("Point")).toHaveLength(2);
    });
  });

  it("registers route markers and lines as one popup target", async () => {
    render(<RouteConditionsLayer />);
    await waitFor(() => {
      expect(fake.state.layers.has("omx-road-conditions-route-line")).toBe(true);
      expect(sourceFeatures("Point")).toHaveLength(1);
      expect(INTERACTIVE_LAYER_IDS.has("omx-road-conditions-route-markers")).toBe(true);
      expect(INTERACTIVE_LAYER_IDS.has("omx-road-conditions-route-line")).toBe(true);
    });

    (
      fake.map as unknown as {
        queryRenderedFeatures: (point: unknown, options?: { layers?: string[] }) => unknown[];
      }
    ).queryRenderedFeatures = (_point, options) =>
      options?.layers?.includes("omx-road-conditions-route-line")
        ? [
            {
              type: "Feature",
              geometry: {
                type: "LineString",
                coordinates: [
                  [8, 50.004],
                  [8, 50.006],
                ],
              },
              properties: { _displayId: "event:oc:1", _sev: 4 },
              layer: { id: "omx-road-conditions-route-line", type: "line" },
            },
          ]
        : [];

    fake.emit("click", {
      point: { x: 10, y: 10 },
      lngLat: { lng: 8, lat: 50.005 },
    });
    expect(popupState.html).toContain("Vollsperrung");
  });

  it("retains route events and reports stale when a refresh fails", async () => {
    render(<RouteConditionsLayer />);
    await waitFor(() => {
      expect(sourceFeatures("Point")).toHaveLength(1);
    });

    fetchMock.mockResolvedValueOnce({ ok: false, events: [] });
    fake.state.zoom = 9;
    fake.emit("zoomend");
    fake.state.zoom = 5;
    fake.emit("zoomend");
    await waitFor(() => expect(useRoadConditionsStore.getState().routeFetchStatus).toBe("stale"));

    expect(sourceFeatures("Point")).toHaveLength(1);
  });

  it("says that an answer lacks a source", async () => {
    fetchMock.mockResolvedValue({ ...ok(events), partial: true });
    render(<RouteConditionsLayer />);
    await waitFor(() => expect(sourceFeatures("Point")).toHaveLength(1));
    expect(useRoadConditionsStore.getState().routeFetchStatus).toBe("partial");
  });

  it("labels an open popup as needing refresh while a route refresh hangs", async () => {
    vi.useFakeTimers();
    let unmount: (() => void) | undefined;
    try {
      fetchMock.mockResolvedValueOnce(
        ok([
          situation({
            ...nth(events, 0),
            kind: "restriction",
            type: "dimension",
            effects: [
              effect("w/height", "dimension_limit", {
                applicability: { kind: "classes", include: [{ class: "truck" }] },
                dimension: "height",
                value: { value: 4, unit: "m" },
                operator: "lte",
                meaning: "maximum_permitted",
              }),
            ],
          }),
        ]),
      );
      ({ unmount } = render(<RouteConditionsLayer />));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const marker = nth(sourceFeatures("Point"), 0);
      fake.setRenderedFeatures("omx-road-conditions-route-markers", [
        {
          ...marker,
          layer: { id: "omx-road-conditions-route-markers", type: "symbol" },
          source: "omx-road-conditions-route",
          state: {},
        } as unknown as import("maplibre-gl").MapGeoJSONFeature,
      ]);
      await act(async () => {
        fake.emit("click", { point: { x: 10, y: 10 }, lngLat: { lng: 8, lat: 50.005 } });
      });
      expect(popupState.html).toContain("roadConditions.effect.dimension_limit");
      expect(popupState.html).not.toContain("roadConditions.freshness.needsRefresh");

      fetchMock.mockImplementationOnce(() => new Promise(() => {}));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(popupState.html).toContain("roadConditions.freshness.needsRefresh");
    } finally {
      unmount?.();
      vi.useRealTimers();
    }
  });

  it("drops a situation at its deadline, with its popup and credit, while no refresh answers", async () => {
    vi.useFakeTimers();
    let unmount: (() => void) | undefined;
    try {
      const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
      const member = (id: string, expiresAt: string) => ({
        ...nth(events, 0),
        id,
        groupId: "g",
        contributors: [{ sourceId: id, name: `Publisher ${id}` }],
        expiresAt,
      });
      fetchMock.mockResolvedValueOnce(
        ok([member("short", inMs(5_000)), member("long", inMs(125_000))]),
      );
      fetchMock.mockResolvedValue({ ok: false, events: [] });
      ({ unmount } = render(<RouteConditionsLayer />));
      const flush = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      const drawn = () =>
        JSON.stringify([...sourceFeatures("Point"), ...sourceFeatures("LineString")]);
      await flush(0);
      expect(drawn()).toContain("Publisher short");
      const marker = nth(sourceFeatures("Point"), 0);
      fake.setRenderedFeatures("omx-road-conditions-route-markers", [
        {
          ...marker,
          layer: { id: "omx-road-conditions-route-markers", type: "symbol" },
          source: SOURCE,
          state: {},
        } as never,
      ]);
      await act(async () => {
        fake.emit("click", { point: { x: 10, y: 10 }, lngLat: { lng: 8, lat: 50.005 } });
      });
      expect(popupState.html).toContain("Publisher short");

      await flush(5_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(drawn()).toContain("Publisher long");
      expect(drawn()).not.toContain("Publisher short");
      expect(popupState.removed).toBe(1);

      await flush(115_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(drawn()).toContain("Publisher long");
      expect(useRoadConditionsStore.getState().routeFetchStatus).toBe("stale");
      await flush(5_000);
      expect(drawn()).toBe("[]");
      expect(useRoadConditionsStore.getState().routeFetchStatus).toBe("error");
    } finally {
      unmount?.();
      vi.useRealTimers();
    }
  });

  it("coalesces a refresh while the route request is still in flight", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(() => new Promise(() => {}));
    const { unmount } = render(<RouteConditionsLayer />);
    try {
      await act(() => vi.advanceTimersByTimeAsync(300_000));
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  const zoomTo = (zoom: number) =>
    act(async () => {
      fake.state.zoom = zoom;
      fake.emit("zoomend");
    });
  const status = () => useRoadConditionsStore.getState().routeFetchStatus;

  it("says nothing more about its last answer once the area overlay takes over", async () => {
    fetchMock.mockResolvedValue({ ok: false, events: [] });
    render(<RouteConditionsLayer />);
    await waitFor(() => expect(status()).toBe("error"));
    await zoomTo(9);
    expect(status()).toBe("idle");
  });

  it("drops a request under way when it stops, and asks anew when it goes on", async () => {
    let answer!: (value: ReturnType<typeof ok<typeof events>> & { partial: true }) => void;
    fetchMock.mockImplementationOnce(() => new Promise((done) => (answer = done)));
    render(<RouteConditionsLayer />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(status()).toBe("loading");
    await zoomTo(9);
    expect(status()).toBe("idle");
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await zoomTo(5);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(status()).toBe("ready"));
    await act(async () => answer({ ...ok(events), partial: true }));
    expect(status()).toBe("ready");
  });

  it("places one marker per MultiPoint endpoint rather than their centroid", async () => {
    // A DATEX-style "zwischen X und Y" closure: only the two endpoints are
    // known, with no path between them. The centroid `representativePoint`
    // would return for this geometry can land off the road; the layer must
    // place a marker at each real endpoint instead (matching the area
    // overlay's own placement in map-layer.tsx).
    fetchMock.mockResolvedValueOnce(
      ok([
        situation({
          id: "oc:2",
          source: "autobahn",
          ...closure,
          headline: text("Vollsperrung", "de"),
          geometry: {
            type: "MultiPoint",
            coordinates: [
              [8, 50.002],
              [8, 50.008],
            ],
          },
        }),
      ]),
    );
    render(<RouteConditionsLayer />);
    await waitFor(() => {
      expect(sourceFeatures("Point")).toHaveLength(2);
    });
    const coords = sourceFeatures("Point").map(
      (feature) => (feature.geometry as GeoJSON.Point).coordinates,
    );
    expect(coords).toEqual(
      expect.arrayContaining([
        [8, 50.002],
        [8, 50.008],
      ]),
    );
  });

  it("does not fetch while the map is at or above the overlay's min zoom", async () => {
    fake = createFakeMap({ styleLoaded: true, zoom: 9 });
    render(<RouteConditionsLayer />);
    // Let any stray microtask run before asserting the negative.
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks for the bounds of a route under way, but not for those of someone's own track", async () => {
    const [route] = DRAWN_STATE.routes;
    useNavigationStore.setState({ status: "navigating", route: route as never });
    render(<RouteConditionsLayer />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    fetchMock.mockClear();
    act(() => useNavigationStore.setState({ followsTrack: true }));
    fake.emit("zoomend");
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
    act(() => useNavigationStore.getState().clearTrip());
  });

  it("fetches immediately on crossing back below min zoom, and pauses again above it", async () => {
    fake = createFakeMap({ styleLoaded: true, zoom: 9 });
    render(<RouteConditionsLayer />);
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();

    fake.state.zoom = 5;
    fake.emit("zoomend");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    fetchMock.mockClear();
    fake.state.zoom = 9;
    fake.emit("zoomend");
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

it("installs route incident layers while unrelated sources are pending without idle", () => {
  fake.state.styleLoaded = false;
  const view = render(<RouteConditionsLayer />);
  expect(fake.map.getLayer("omx-road-conditions-route-markers")).toBeDefined();
  expect(fake.map.getLayer("omx-road-conditions-route-line")).toBeDefined();
  view.unmount();
});
