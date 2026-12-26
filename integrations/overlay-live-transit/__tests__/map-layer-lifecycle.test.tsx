import { useNavigationStore } from "@openmapx/core";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import type { GeoJSONSourceDiff, MapGeoJSONFeature } from "maplibre-gl";
import * as maplibregl from "maplibre-gl";
import { Profiler } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { INTERACTIVE_LAYER_IDS } from "@/integration-api/map/interactiveLayers";
import { act, createFakeMap, createQueryWrapper, type FakeMap, nth, render } from "@/test";
import { LiveTransitLayer } from "../map-layer";
import { useLiveTransitStore } from "../store";
import type { LiveTransitSnapshot } from "../types";

let fake: FakeMap;
let styleVersion = 0;
const mapRef = {
  get current() {
    return fake.map;
  },
};
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef, mapReady: true, styleVersion }),
}));
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useOptionalEnv: () => ({ apiUrl: "https://api.test" }),

  useEnv: () => ({ apiUrl: "https://api.test" }),
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const SOURCE = "live-transit-source";
const ICON = "live-transit-icon";
const RING = "live-transit-onroute-ring";
const NOW = "2026-10-16T12:00:00Z";
const receipt = { sourceId: "observed-feed", name: "Captured vehicle supplier" };
const snapshot: LiveTransitSnapshot = {
  vehicles: [
    {
      id: "bus-42",
      provider: "observed-feed",
      sourceId: "observed-feed",
      tripId: "trip-current",
      mode: "bus",
      displayLabel: "42",
      lat: 50,
      lng: 6,
      bearing: 90,
      updatedAt: NOW,
      positionKind: "observed",
      contributors: [receipt],
    },
  ],
  alerts: [],
};
function itinerary(tripId: string): TripItinerary {
  return {
    duration: 600,
    startTime: NOW,
    endTime: "2026-10-16T12:10:00Z",
    transfers: 0,
    walkDistance: 0,
    legs: [
      {
        tripId,
        mode: "bus",
        startTime: NOW,
        endTime: "2026-10-16T12:10:00Z",
        from: { name: "Start", lat: 50, lng: 6 },
        to: { name: "End", lat: 50.1, lng: 6.1 },
        geometry: {
          type: "LineString",
          coordinates: [
            [6, 50],
            [6.1, 50.1],
          ],
        },
      },
    ],
  };
}
function vehicleData() {
  return fake.state.sources.get(SOURCE)?.data as GeoJSON.FeatureCollection | undefined;
}
/** Whether the vehicles answer clicks through the shared overlay pipeline. */
function delegatedClickCount() {
  return INTERACTIVE_LAYER_IDS.has(ICON) ? (fake.state.handlers.get("click")?.size ?? 0) : 0;
}
function expectRetainedVehicle() {
  expect(vehicleData()?.features).toHaveLength(1);
  expect(vehicleData()?.features[0]).toMatchObject({
    id: "bus-42",
    geometry: { type: "Point", coordinates: [6, 50] },
    properties: { id: "bus-42", tripId: "trip-current", displayLabel: "42" },
  });
  expect(JSON.parse(String(vehicleData()?.features[0]?.properties?._mapAttributions))).toEqual([
    receipt,
  ]);
  expect(fake.map.getFilter(RING)).toEqual([
    "in",
    ["get", "tripId"],
    ["literal", ["trip-current"]],
  ]);
  expect(delegatedClickCount()).toBe(1);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  styleVersion = 0;
  fake = createFakeMap({ zoom: 12 });
  useLiveTransitStore.setState({
    layerVisible: true,
    excludedProviders: new Set(),
    excludedModes: new Set(),
    excludedCodespaces: new Set(),
  });
  useNavigationStore.setState({
    kind: "transit",
    status: "navigating",
    itinerary: itinerary("trip-obsolete"),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => snapshot })),
  );
});
afterEach(() => {
  act(() => {
    useLiveTransitStore.setState({ layerVisible: false });
    useNavigationStore.setState({ kind: "ground", status: "idle", itinerary: null });
  });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("distinguishes an unavailable snapshot from an empty successful refresh", async () => {
  vi.mocked(fetch)
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ vehicles: [], alerts: [] }));
  render(<LiveTransitLayer />);
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(useLiveTransitStore.getState().status).toBe("unavailable");
  act(() => fake.emit("moveend"));
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(useLiveTransitStore.getState()).toMatchObject({
    status: null,
    totalVehicleCount: 0,
    lastUpdated: expect.any(Number),
  });
});
it("suspends map snapshot polls and queued move refreshes while hidden and resumes on return", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const view = render(<LiveTransitLayer />);
  try {
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(fetch).toHaveBeenCalledTimes(1);
    act(() => fake.emit("moveend"));
    visibility.mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => vi.advanceTimersByTimeAsync(45_000));
    expect(fetch).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vehicleData()?.features).toHaveLength(1);
  } finally {
    view.unmount();
    visibility.mockRestore();
  }
});

it("aborts pending snapshots when hidden and retires old observations before a slow resume", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const view = render(<LiveTransitLayer />);
  try {
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(vehicleData()?.features).toHaveLength(1);
    vi.mocked(fetch).mockImplementation(() => new Promise(() => {}));
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    const signal = vi.mocked(fetch).mock.lastCall?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    visibility.mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(signal?.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(121_000));
    visibility.mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(vehicleData()?.features).toHaveLength(0);
    expect(useLiveTransitStore.getState().visibleVehicleCount).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally {
    view.unmount();
    visibility.mockRestore();
  }
});

it("does not replace an already empty vehicle source on each poll", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => ({ vehicles: [], alerts: [] }) })),
  );
  const view = render(<LiveTransitLayer />);
  await act(async () => vi.advanceTimersByTimeAsync(0));
  const initial = fake.state.counts.setData.get(SOURCE);
  expect(vehicleData()?.features).toHaveLength(0);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fake.state.counts.setData.get(SOURCE)).toBe(initial);
  view.unmount();
});

it.each(["hide", "unmount"] as const)(
  "retains vehicles and the current itinerary across a pending-source style replacement, then cleans up on %s",
  async (teardown) => {
    const view = render(<LiveTransitLayer />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(vehicleData()?.features).toHaveLength(1);
    act(() => useNavigationStore.setState({ itinerary: itinerary("trip-current") }));
    expectRetainedVehicle();
    const oldSource = fake.map.getSource(SOURCE);

    // MapLibre can publish the new parsed style before its sources settle.
    fake.state.styleLoaded = false;
    act(() => {
      fake.map.setStyle({ version: 8, sources: {}, layers: [] });
    });
    expect(fake.map.isStyleLoaded()).toBe(false);
    expect(fake.map.getSource(SOURCE)).not.toBe(oldSource);
    expectRetainedVehicle();

    // The host also invalidates style-bound React effects after the style event.
    styleVersion++;
    view.rerender(<LiveTransitLayer />);
    expectRetainedVehicle();
    const source = fake.map.getSource(SOURCE);
    const setDataCount = fake.state.counts.setData.get(SOURCE);
    const addLayerCount = fake.state.counts.addLayer.get(ICON);
    act(() => {
      for (let i = 0; i < 10; i++) fake.emit("styledata");
    });
    expectRetainedVehicle();
    expect(fake.map.getSource(SOURCE)).toBe(source);
    expect(fake.state.counts.setData.get(SOURCE)).toBe(setDataCount);
    expect(fake.state.counts.addLayer.get(ICON)).toBe(addLayerCount);

    if (teardown === "hide") act(() => useLiveTransitStore.setState({ layerVisible: false }));
    else view.unmount();
    expect(fake.map.getSource(SOURCE)).toBeUndefined();
    expect(fake.map.getLayer(ICON)).toBeUndefined();
    expect(fake.map.getLayer(RING)).toBeUndefined();
    expect(delegatedClickCount()).toBe(0);
    act(() => {
      fake.emit("idle");
      fake.emit("styledata");
      fake.emit("render");
    });
    expect(fake.map.getSource(SOURCE)).toBeUndefined();
    expect(fake.map.getLayer(ICON)).toBeUndefined();
    expect(delegatedClickCount()).toBe(0);
    view.unmount();
  },
);

it("republishes the full vehicle collection into a rebuilt source before diffing again", async () => {
  const diffs: Array<{ source: unknown; diff: { update?: Array<{ id: unknown }> } }> = [];
  const addSource = fake.map.addSource.bind(fake.map);
  vi.spyOn(fake.map, "addSource").mockImplementation((id, spec) => {
    addSource(id, spec);
    const source = fake.state.sources.get(id) as Record<string, unknown> | undefined;
    if (id === SOURCE && source) {
      source.updateData = (diff: { update?: Array<{ id: unknown }> }) => {
        diffs.push({ source, diff });
      };
    }
    return fake.map;
  });
  const bus = nth(snapshot.vehicles, 0);
  const others = ["bus-43", "bus-44"].map((id) => ({ ...bus, id }));
  let current: LiveTransitSnapshot = { ...snapshot, vehicles: [bus, ...others] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => current })),
  );
  const relabel = (displayLabel: string): LiveTransitSnapshot => ({
    ...snapshot,
    vehicles: [{ ...bus, displayLabel }, ...others],
  });
  const poll = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
  };

  const view = render(<LiveTransitLayer />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  current = relabel("42");
  await poll();
  expect(diffs).toHaveLength(0);
  current = relabel("42A");
  await poll();
  expect(diffs).toHaveLength(1);
  expect(nth(diffs, 0).source).toBe(fake.map.getSource(SOURCE));
  expect(nth(diffs, 0).diff.update).toEqual([
    { id: "bus-42", addOrUpdateProperties: [{ key: "displayLabel", value: "42A" }] },
  ]);

  act(() => {
    fake.map.setStyle({ version: 8, sources: {}, layers: [] });
  });
  const rebuilt = fake.map.getSource(SOURCE);
  expect(rebuilt).not.toBe(nth(diffs, 0).source);
  expect(vehicleData()?.features).toHaveLength(3);
  expect(vehicleData()?.features[0]?.properties).toMatchObject({ displayLabel: "42A" });
  expect(diffs).toHaveLength(1);

  current = relabel("42B");
  await poll();
  expect(diffs).toHaveLength(2);
  expect(nth(diffs, 1).source).toBe(rebuilt);
  expect(nth(diffs, 1).diff.update?.map((entry) => entry.id)).toEqual(["bus-42"]);

  current = { ...snapshot, vehicles: [{ ...bus, fieldContributors: { lat: [receipt] } }] };
  await poll();
  expect(nth(diffs, 2).diff).toMatchObject({ remove: ["bus-43", "bus-44"] });
  current = snapshot;
  await poll();
  expect(nth(diffs, 3).diff.update).toMatchObject([
    { id: "bus-42", removeProperties: ["_mapFieldAttributions"] },
  ]);
  view.unmount();
});

it("animates vehicle positions without intermediate React re-renders and preserves frame attributions", async () => {
  const diffs: GeoJSONSourceDiff[] = [];
  const addSource = fake.map.addSource.bind(fake.map);
  vi.spyOn(fake.map, "addSource").mockImplementation((id, spec) => {
    addSource(id, spec);
    const source = fake.state.sources.get(id) as
      | (Record<string, unknown> & { data?: GeoJSON.FeatureCollection })
      | undefined;
    if (id === SOURCE && source) {
      source.updateData = (diff: GeoJSONSourceDiff) => {
        diffs.push(diff);
        const byId = new Map<string | number, GeoJSON.Feature>();
        for (const f of source.data?.features ?? []) byId.set(f.id ?? String(f.properties?.id), f);
        for (const rm of diff.remove ?? []) byId.delete(rm);
        for (const add of diff.add ?? []) byId.set(add.id ?? String(add.properties?.id), add);
        for (const upd of diff.update ?? []) {
          const existing = byId.get(upd.id);
          if (!existing) continue;
          const props = { ...(existing.properties ?? {}) };
          for (const entry of upd.addOrUpdateProperties ?? []) props[entry.key] = entry.value;
          for (const key of upd.removeProperties ?? []) delete props[key];
          byId.set(upd.id, {
            ...existing,
            geometry: upd.newGeometry ?? existing.geometry,
            properties: props,
          });
        }
        source.data = { type: "FeatureCollection", features: [...byId.values()] };
      };
    }
    return fake.map;
  });

  const oldReceipt = { sourceId: "old-feed", name: "Old supplier" };
  const newReceipt = { sourceId: "new-feed", name: "New supplier" };
  const bus = nth(snapshot.vehicles, 0);
  const parked = { ...bus, id: "bus-43", lat: 50.1, lng: 6.1, contributors: [oldReceipt] };
  let current: LiveTransitSnapshot = {
    vehicles: [{ ...bus, lat: 50, lng: 6, speed: 5, contributors: [oldReceipt] }, parked],
    alerts: [],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => current })),
  );

  let nowMs = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => nowMs);
  let nextRafId = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    }),
  );
  vi.stubGlobal(
    "cancelAnimationFrame",
    vi.fn((id: number) => {
      rafQueue.delete(id);
    }),
  );
  const flushRaf = (ts: number) => {
    nowMs = ts;
    const batch = [...rafQueue.entries()];
    rafQueue.clear();
    act(() => {
      for (const [, cb] of batch) cb(ts);
    });
  };

  let renders = 0;
  const view = render(
    <Profiler
      id="live-transit"
      onRender={() => {
        renders++;
      }}
    >
      <LiveTransitLayer />
    </Profiler>,
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });

  current = {
    vehicles: [{ ...bus, lat: 50.02, lng: 6.04, speed: 15, contributors: [newReceipt] }, parked],
    alerts: [],
  };
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(rafQueue.size).toBe(1);
  renders = 0;
  diffs.length = 0;

  // Frame 0 (progress = 0): initial attribution phase, 0 React re-renders
  flushRaf(1_000);
  expect(renders).toBe(0);
  const frame0 = vehicleData()?.features.find((f) => f.id === "bus-42");
  expect(frame0?.geometry).toEqual({ type: "Point", coordinates: [6, 50] });
  const frame0Fields = JSON.parse(String(frame0?.properties?._mapFieldAttributions));
  expect(frame0Fields.lat.map((r: { name: string }) => r.name)).toEqual(["Old supplier"]);
  expect(frame0Fields.displayLabel.map((r: { name: string }) => r.name)).toEqual(["New supplier"]);

  // Mid-frame (progress = 0.5): blended attribution phase, still 0 React re-renders
  flushRaf(1_550);
  expect(renders).toBe(0);
  const mid = vehicleData()?.features.find((f) => f.id === "bus-42");
  const [midLng, midLat] = (mid?.geometry as GeoJSON.Point).coordinates;
  expect(midLng).toBeCloseTo(6.02, 5);
  expect(midLat).toBeCloseTo(50.01, 5);
  const midFields = JSON.parse(String(mid?.properties?._mapFieldAttributions));
  expect(midFields.lat.map((r: { name: string }) => r.name)).toEqual([
    "Old supplier",
    "New supplier",
  ]);
  expect(diffs.at(-1)?.update?.map((u) => u.id)).toEqual(["bus-42"]);

  // Second intermediate frame (progress = 0.75): smooth movement, 0 React re-renders
  flushRaf(1_825);
  expect(renders).toBe(0);
  const late = vehicleData()?.features.find((f) => f.id === "bus-42");
  expect((late?.geometry as GeoJSON.Point).coordinates[0]).toBeGreaterThan(6.02);

  // Final frame (progress = 1): commits target state and removes _mapFieldAttributions
  flushRaf(2_100);
  expect(rafQueue.size).toBe(0);
  expect(renders).toBe(1);
  const end = vehicleData()?.features.find((f) => f.id === "bus-42");
  expect(end?.geometry).toEqual({ type: "Point", coordinates: [6.04, 50.02] });
  expect(end?.properties?._mapFieldAttributions).toBeUndefined();
  expect(JSON.parse(String(end?.properties?._mapAttributions))).toEqual([newReceipt]);
  expect(diffs.at(-1)?.update).toMatchObject([
    { id: "bus-42", removeProperties: ["_mapFieldAttributions"] },
  ]);
  view.unmount();
});

it("tracks an open popup smoothly during animation and cancels cleanly on rapid replacement or hide", async () => {
  const setLngLatSpy = vi.spyOn(maplibregl.Popup.prototype, "setLngLat");
  const addToSpy = vi.spyOn(maplibregl.Popup.prototype, "addTo").mockReturnThis();

  const bus = nth(snapshot.vehicles, 0);
  let current: LiveTransitSnapshot = {
    vehicles: [{ ...bus, lat: 50, lng: 6, speed: 10 }],
    alerts: [],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => current })),
  );

  let nowMs = 5_000;
  vi.spyOn(performance, "now").mockImplementation(() => nowMs);
  let nextRafId = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    }),
  );
  vi.stubGlobal(
    "cancelAnimationFrame",
    vi.fn((id: number) => {
      rafQueue.delete(id);
    }),
  );
  const flushRaf = (ts: number) => {
    nowMs = ts;
    const batch = [...rafQueue.entries()];
    rafQueue.clear();
    act(() => {
      for (const [, cb] of batch) cb(ts);
    });
  };

  let renders = 0;
  const view = render(
    <Profiler
      id="live-transit-popup"
      onRender={() => {
        renders++;
      }}
    >
      <LiveTransitLayer />
    </Profiler>,
    { wrapper: createQueryWrapper() },
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });

  const initialFeature = vehicleData()?.features[0];
  fake.setRenderedFeatures(ICON, [initialFeature as unknown as MapGeoJSONFeature]);
  act(() => {
    fake.emit("click", { point: { x: 10, y: 10 } });
  });
  expect(addToSpy).toHaveBeenCalledTimes(1);
  setLngLatSpy.mockClear();

  // Snapshot 2: vehicle moves with constant speed (so popup text doesn't change)
  current = { vehicles: [{ ...bus, lat: 50.02, lng: 6.04, speed: 10 }], alerts: [] };
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  renders = 0;

  flushRaf(5_000);
  flushRaf(5_550); // progress = 0.5 -> ~[6.02, 50.01]
  const lastCoords = setLngLatSpy.mock.lastCall?.[0] as [number, number];
  expect(lastCoords[0]).toBeCloseTo(6.02, 5);
  expect(lastCoords[1]).toBeCloseTo(50.01, 5);
  // Frame 0 updates popup content once for the new snapshot; mid-frame only moves coordinates.
  expect(renders).toBe(1);

  // Rapid snapshot 3 replaces in-flight animation from mid-flight position ~[6.02, 50.01]
  current = { vehicles: [{ ...bus, lat: 50.03, lng: 6.06, speed: 10 }], alerts: [] };
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(rafQueue.size).toBe(1);
  flushRaf(5_550); // progress = 0 of new animation starts at mid-flight ~[6.02, 50.01]
  const restartedCoords = setLngLatSpy.mock.lastCall?.[0] as [number, number];
  expect(restartedCoords[0]).toBeCloseTo(6.02, 5);
  expect(restartedCoords[1]).toBeCloseTo(50.01, 5);

  // Hiding the layer mid-animation cancels rAF and clears the selected vehicle cleanly
  act(() => useLiveTransitStore.setState({ layerVisible: false }));
  expect(rafQueue.size).toBe(0);
  expect(useLiveTransitStore.getState().selectedVehicleId).toBeNull();

  setLngLatSpy.mockRestore();
  addToSpy.mockRestore();
  view.unmount();
});
