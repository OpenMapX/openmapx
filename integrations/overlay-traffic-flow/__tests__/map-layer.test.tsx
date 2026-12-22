import type { MapLayerMouseEvent } from "maplibre-gl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTERACTIVE_LAYER_IDS } from "@/integration-api/map/interactiveLayers";
import { registerMapOverlayInteraction } from "@/integration-api/map/mapInteractionArbiter";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { act, createFakeMap, type FakeMap, render } from "@/test";
import { useTrafficFlowStore } from "../store";
import { TRAFFIC_FLOW_WITH_DATA_FILTER } from "../visual-style";

let fake: FakeMap;

vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({
    mapRef: { current: fake.map },
    mapReady: true,
    styleVersion: 0,
  }),
}));

vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useOptionalEnv: () => undefined,
  useEnv: () => ({ martinBaseUrl: "https://api.test/martin" }),
}));

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

// `t(key)` under the mock above returns "trafficFlow.<key>" — assertions below
// check for those stable keys rather than the real translated copy.
const popupState = vi.hoisted(() => ({ html: "", closed: [] as Array<() => void> }));
vi.mock("maplibre-gl", () => ({
  Popup: class FakePopup {
    setLngLat() {
      return this;
    }
    setHTML(html: string) {
      popupState.html = html;
      return this;
    }
    on(event: string, callback: () => void) {
      if (event === "close") popupState.closed.push(callback);
      return this;
    }
    addTo() {
      return this;
    }
    remove() {
      return this;
    }
  },
}));

import { TrafficFlowLayer } from "../map-layer";

const SRC = "omx-traffic-flow-src";
const CASING = "omx-traffic-flow-casing";
const COLOR = "omx-traffic-flow-color";
const INCIDENT = "test-incident-layer";

const COLOR_EXPR = [
  "case",
  ["any", ["==", ["get", "los"], "blocked"], ["==", ["get", "speed_ratio"], null]],
  [
    "match",
    ["get", "los"],
    "queuing",
    "#e8112d",
    "stationary",
    "#7e0023",
    "blocked",
    "#7e0023",
    "heavy",
    "#ff8c00",
    "#2ecc40",
  ],
  [
    "interpolate",
    ["linear"],
    ["get", "speed_ratio"],
    0.0,
    "#7e0023",
    0.25,
    "#e8112d",
    0.5,
    "#ff8c00",
    0.75,
    "#ffd500",
    1.0,
    "#2ecc40",
  ],
];

/** A Martin `/catalog` answer that serves the flow source. */
const SERVING_CATALOG = { tiles: { segment_flow: { content_type: "application/x-protobuf" } } };

/** Stubs `fetch`; a throwing `response` stands for a network failure, which rejects. */
function stubCatalog(response: () => Response) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response());
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const flushCatalog = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  fake = createFakeMap();
  stubCatalog(() => Response.json(SERVING_CATALOG));
  useTrafficFlowStore.setState({ panelOpen: false, layerVisible: false, unavailable: false });
  popupState.html = "";
  popupState.closed = [];
  useMapAttributionStore.setState({ byLayer: {} });
  INTERACTIVE_LAYER_IDS.delete(COLOR);
  INTERACTIVE_LAYER_IDS.delete(INCIDENT);
});

describe("TrafficFlowLayer", () => {
  it("does not register the source/layers while hidden", () => {
    render(<TrafficFlowLayer />);

    expect(fake.state.sources.has(SRC)).toBe(false);
    expect(fake.state.layers.has(COLOR)).toBe(false);
    expect(fake.state.layers.has(CASING)).toBe(false);
    expect(INTERACTIVE_LAYER_IDS.has(COLOR)).toBe(false);
  });

  it("registers a vector source plus casing + color line layers when visible", () => {
    useTrafficFlowStore.setState({ panelOpen: true, layerVisible: true });
    render(<TrafficFlowLayer />);

    const source = fake.state.sources.get(SRC);
    expect(source?.type).toBe("vector");
    expect(source?.tiles).toEqual(["https://api.test/martin/segment_flow/{z}/{x}/{y}"]);

    const casing = fake.state.layers.get(CASING);
    expect(casing?.type).toBe("line");
    expect(casing?.source).toBe(SRC);
    expect(casing?.["source-layer"]).toBe("segment_flow");

    const color = fake.state.layers.get(COLOR);
    expect(color?.type).toBe("line");
    expect(color?.source).toBe(SRC);
    expect(color?.["source-layer"]).toBe("segment_flow");

    const paint = color?.paint as Record<string, unknown>;
    expect(paint["line-color"]).toEqual(COLOR_EXPR);
    // Both layers leave out roads without traffic data, outline included.
    expect(casing?.filter).toEqual(TRAFFIC_FLOW_WITH_DATA_FILTER);
    expect(color?.filter).toEqual(TRAFFIC_FLOW_WITH_DATA_FILTER);
  });

  it("registers COLOR as an interactive layer and opens a popup with speed/LOS/confidence on click", () => {
    useTrafficFlowStore.setState({ panelOpen: true, layerVisible: true });
    const { unmount } = render(<TrafficFlowLayer />);

    expect(INTERACTIVE_LAYER_IDS.has(COLOR)).toBe(true);

    const clickEvent = {
      lngLat: { lng: 5, lat: 52 },
      point: { x: 10, y: 10 },
      features: [
        {
          properties: {
            highway: "motorway",
            speed_ratio: 0.42,
            los: "heavy",
            confidence: "measured",
            current_kph: 42,
            free_flow_kph: 100,
          },
        },
      ],
    } as unknown as MapLayerMouseEvent;
    (
      fake.map as unknown as {
        queryRenderedFeatures: (point: unknown, options?: { layers?: string[] }) => unknown[];
      }
    ).queryRenderedFeatures = () => clickEvent.features ?? [];
    fake.emit("click", clickEvent);

    expect(popupState.html).toContain("42 km/h");
    expect(popupState.html).toContain("100 km/h");
    expect(popupState.html).toContain("42%");
    expect(popupState.html).toContain("trafficFlow.los.heavy");
    expect(popupState.html).toContain("trafficFlow.confidence.measured");

    unmount();
    expect(INTERACTIVE_LAYER_IDS.has(COLOR)).toBe(false);
  });

  it("does not open a popup when the click carries no feature", () => {
    useTrafficFlowStore.setState({ panelOpen: true, layerVisible: true });
    render(<TrafficFlowLayer />);

    fake.emit("click", {
      lngLat: { lng: 5, lat: 52 },
      features: [],
    } as unknown as MapLayerMouseEvent);

    expect(popupState.html).toBe("");
  });

  it("lets incident interaction win over flow and still opens flow by itself", () => {
    useTrafficFlowStore.setState({ panelOpen: true, layerVisible: true });
    const { unmount } = render(<TrafficFlowLayer />);
    fake.state.layers.set(INCIDENT, { id: INCIDENT, type: "line" });

    const flowFeature = {
      type: "Feature",
      properties: { highway: "primary", speed_ratio: 0.5, los: "heavy" },
      geometry: {
        type: "LineString",
        coordinates: [
          [5, 52],
          [5.01, 52],
        ],
      },
      layer: { id: COLOR, type: "line" },
    };
    const incidentFeature = {
      ...flowFeature,
      properties: { headline: "Roadworks" },
      layer: { id: INCIDENT, type: "line" },
    };
    (
      fake.map as unknown as {
        queryRenderedFeatures: (point: unknown, options?: { layers?: string[] }) => unknown[];
      }
    ).queryRenderedFeatures = (_point, options) =>
      options?.layers?.includes(INCIDENT) ? [incidentFeature] : [flowFeature];

    const incidentClick = vi.fn();
    const unregisterIncident = registerMapOverlayInteraction(fake.map, {
      id: "test-incident",
      layerIds: [INCIDENT],
      priority: 100,
      onClick: incidentClick,
    });

    fake.emit("click", { point: { x: 10, y: 10 }, lngLat: { lng: 5, lat: 52 } });
    expect(incidentClick).toHaveBeenCalledOnce();
    expect(popupState.html).toBe("");

    unregisterIncident();
    fake.emit("click", { point: { x: 10, y: 10 }, lngLat: { lng: 5, lat: 52 } });
    expect(popupState.html).toContain("50%");

    fake.emit("mousemove", { point: { x: 10, y: 10 } });
    expect(fake.map.getCanvasContainer().style.cursor).toBe("pointer");

    unmount();
  });
});

it("keeps visible field credits separate from popup-only credits", () => {
  vi.useFakeTimers();
  try {
    useTrafficFlowStore.setState({ panelOpen: true, layerVisible: true });
    render(<TrafficFlowLayer />);
    const credit = (sourceId: string) => ({ sourceId, name: sourceId });
    const feature = {
      type: "Feature" as const,
      geometry: {
        type: "LineString" as const,
        coordinates: [
          [5, 52],
          [5.01, 52],
        ],
      },
      properties: {
        speed_ratio: 0.5,
        current_kph: 20,
        free_flow_kph: 40,
        los: "queuing",
        confidence: "measured",
        field_contributors: JSON.stringify({
          geometry: [credit("geometry")],
          ratio: [credit("ratio-a")],
          speed: [credit("ratio-a")],
          freeFlow: [credit("geometry")],
          los: [credit("popup-los-b")],
          confidence: [credit("ratio-a")],
        }),
      },
    };
    fake.setRenderedFeatures(COLOR, [feature] as never); // Click query remains exact.
    const query = vi.spyOn(fake.map, "queryRenderedFeatures");
    const buckets = new Set([COLOR, CASING]);
    for (const id of [COLOR, CASING])
      Object.assign(fake.map.getLayer(id) ?? {}, { sourceLayer: "segment_flow" });
    Object.assign(fake.map, {
      style: {
        getLayer: (id: string) => ({
          ...fake.map.getLayer(id),
          paint: { get: () => ({ value: 1 }) },
        }),
        tileManagers: {
          [SRC]: {
            getSource: () => fake.map.getSource(SRC),
            getVisibleCoordinates: () => [1],
            getTile: () => ({
              hasData: () => true,
              getBucket: (layer: { id: string }) =>
                buckets.has(layer.id) ? { uploaded: true, isEmpty: () => false } : undefined,
              latestFeatureIndex: {
                rawTileData: new ArrayBuffer(8),
                encoding: "mvt",
                loadVTLayers: () => ({ segment_flow: { length: 1, feature: () => feature } }),
              },
            }),
          },
        },
      },
    });
    const html = () =>
      Object.values(useMapAttributionStore.getState().byLayer)
        .flat()
        .map((entry) => entry.fullHtml)
        .join(" ");
    act(() => {
      fake.emit("render");
      vi.advanceTimersByTime(250);
    });
    expect(html()).toContain("ratio-a");
    expect(html()).not.toContain("popup-los-b");
    expect(query).not.toHaveBeenCalled();
    act(() => fake.emit("click", { point: { x: 10, y: 10 }, lngLat: { lng: 5, lat: 52 } }));
    expect(html()).toContain("popup-los-b");
    act(() =>
      popupState.closed.forEach((close) => {
        close();
      }),
    );
    expect(html()).not.toContain("popup-los-b");
    expect(html()).toContain("ratio-a");
    buckets.delete(COLOR);
    act(() => {
      fake.emit("render");
      vi.advanceTimersByTime(250);
    });
    expect(html()).not.toContain("ratio-a");
    expect(html()).toContain("geometry");
    buckets.delete(CASING);
    act(() => {
      fake.emit("render");
      vi.advanceTimersByTime(250);
    });
    expect(html()).toBe("");
  } finally {
    vi.useRealTimers();
  }
});

describe("TrafficFlowLayer tile availability", () => {
  const unavailable = () => useTrafficFlowStore.getState().unavailable;

  it("asks Martin's catalog, uncached, and stays available when it serves the flow source", async () => {
    const fetchMock = stubCatalog(() => Response.json(SERVING_CATALOG));
    useTrafficFlowStore.setState({ panelOpen: true, layerVisible: true, unavailable: true });
    render(<TrafficFlowLayer />);
    await flushCatalog();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.test/martin/catalog");
    expect(fetchMock.mock.calls[0]?.[1]?.cache).toBe("no-store");
    expect(unavailable()).toBe(false);
  });

  it.each([
    ["a catalog without the flow source", () => Response.json({ tiles: { other: {} } })],
    ["a missing Martin route", () => new Response("404 page not found", { status: 404 })],
    [
      "an unreachable Martin",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ])("marks the overlay unavailable for %s", async (_, response) => {
    stubCatalog(response);
    useTrafficFlowStore.setState({ panelOpen: true, layerVisible: true });
    render(<TrafficFlowLayer />);
    await flushCatalog();

    expect(unavailable()).toBe(true);
  });

  it("marks a failed tile of its own source unavailable and ignores other sources' errors", async () => {
    useTrafficFlowStore.setState({ panelOpen: true, layerVisible: true });
    render(<TrafficFlowLayer />);
    await flushCatalog();

    act(() => fake.emit("error", { error: new Error("tile 500"), sourceId: "basemap" }));
    act(() => fake.emit("error", { error: new Error("style") }));
    expect(unavailable()).toBe(false);

    act(() => fake.emit("error", { error: new Error("tile 500"), sourceId: SRC, tile: {} }));
    expect(unavailable()).toBe(true);
  });

  it("clears the state once a tile of its own source loads", async () => {
    useTrafficFlowStore.setState({ panelOpen: true, layerVisible: true });
    render(<TrafficFlowLayer />);
    await flushCatalog();
    act(() => fake.emit("error", { error: new Error("tile 502"), sourceId: SRC, tile: {} }));

    act(() => fake.emit("sourcedata", { sourceId: SRC, dataType: "source" }));
    act(() => fake.emit("sourcedata", { sourceId: "basemap", dataType: "source", tile: {} }));
    expect(unavailable()).toBe(true);

    act(() => fake.emit("sourcedata", { sourceId: SRC, dataType: "source", tile: {} }));
    expect(unavailable()).toBe(false);
  });

  it("neither probes nor listens while hidden, and stops listening on unmount", async () => {
    const fetchMock = stubCatalog(() => Response.json({ tiles: {} }));
    const hidden = render(<TrafficFlowLayer />);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fake.state.handlers.get("error")?.size ?? 0).toBe(0);
    hidden.unmount();

    useTrafficFlowStore.setState({ panelOpen: true, layerVisible: true });
    const { unmount } = render(<TrafficFlowLayer />);
    expect(fake.state.handlers.get("error")?.size).toBe(1);
    expect(fake.state.handlers.get("sourcedata")?.size).toBe(1);
    unmount();
    await flushCatalog();

    expect(fake.state.handlers.get("error")?.size ?? 0).toBe(0);
    expect(fake.state.handlers.get("sourcedata")?.size ?? 0).toBe(0);
    expect(unavailable()).toBe(false);
  });
});
