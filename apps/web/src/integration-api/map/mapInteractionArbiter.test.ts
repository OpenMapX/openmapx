import { useParkingStore } from "@openmapx/core";
import type { MapGeoJSONFeature, Map as MaplibreMap, MapMouseEvent } from "maplibre-gl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { INTERACTIVE_LAYER_IDS } from "@/integration-api/map/interactiveLayers";
import {
  hasInteractiveHit,
  type MapOverlayInteractionEvent,
  registerMapOverlayInteraction,
  removeMapOverlayPopup,
  replaceMapOverlayPopup,
} from "./mapInteractionArbiter";

type Handler = (...args: unknown[]) => void;

function createMap() {
  const handlers = new Map<string, Set<Handler>>();
  const existingLayers = new Set<string>();
  const hits = new Map<string, MapGeoJSONFeature[]>();
  const canvas = { style: { cursor: "" } };
  const map = {
    on(event: string, handler: Handler) {
      const set = handlers.get(event) ?? new Set<Handler>();
      set.add(handler);
      handlers.set(event, set);
      return map;
    },
    off(event: string, handler: Handler) {
      handlers.get(event)?.delete(handler);
      return map;
    },
    getLayer(id: string) {
      return existingLayers.has(id) ? { id } : undefined;
    },
    queryRenderedFeatures(_point: unknown, options?: { layers?: string[] }) {
      return (options?.layers ?? []).flatMap((id) => hits.get(id) ?? []);
    },
    getCanvasContainer() {
      return canvas;
    },
    emit(event: string, payload?: unknown) {
      for (const handler of handlers.get(event) ?? []) handler(payload);
    },
    addLayer(id: string) {
      existingLayers.add(id);
    },
    setHits(id: string, features: MapGeoJSONFeature[]) {
      hits.set(id, features);
    },
    handlerCount(event: string) {
      return handlers.get(event)?.size ?? 0;
    },
  };
  return { map: map as unknown as MaplibreMap, state: map };
}

function feature(id: string): MapGeoJSONFeature {
  return {
    type: "Feature",
    id,
    geometry: { type: "Point", coordinates: [6.77, 51.2] },
    properties: { id },
    layer: { id, type: "circle" },
    source: "test",
    sourceLayer: undefined,
    state: {},
  } as unknown as MapGeoJSONFeature;
}

function event(overrides: Partial<MapMouseEvent> = {}): MapMouseEvent {
  return {
    point: { x: 10, y: 20 },
    lngLat: { lng: 6.77, lat: 51.2 },
    ...overrides,
  } as unknown as MapMouseEvent;
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

describe("map interaction arbiter", () => {
  it("ignores expired features for hover and basemap clicks while retaining other hits", () => {
    const { map, state } = createMap();
    state.addLayer("alert");
    state.setHits("alert", [feature("alert")]);
    let current = false;
    const unregister = registerMapOverlayInteraction(map, {
      id: "weather",
      layerIds: ["alert"],
      priority: 20,
      acceptFeature: () => current,
      onClick: vi.fn(),
    });
    state.emit("mousemove", event());
    expect(map.getCanvasContainer().style.cursor).toBe("");
    expect(hasInteractiveHit(map, event().point, ["alert"])).toBe(false);
    state.setHits("route", [feature("route")]);
    expect(hasInteractiveHit(map, event().point, ["alert", "route"])).toBe(true);
    current = true;
    expect(hasInteractiveHit(map, event().point, ["alert"])).toBe(true);
    unregister();
  });

  it("suppresses an overlay popup for a picker-owned click", () => {
    const { map, state } = createMap();
    state.addLayer("test-incident");
    state.setHits("test-incident", [feature("incident")]);
    const open = vi.fn();
    const unregister = registerMapOverlayInteraction(map, {
      id: "owned",
      layerIds: ["test-incident"],
      priority: 10,
      onClick: open,
    });
    useParkingStore.getState().setPicking(true);
    state.emit("click", event());
    expect(open).not.toHaveBeenCalled();
    useParkingStore.getState().reset();
    state.emit("click", event());
    expect(open).toHaveBeenCalledTimes(1);
    unregister();
  });
  beforeEach(() => {
    useParkingStore.getState().reset();
    INTERACTIVE_LAYER_IDS.delete("test-incident");
    INTERACTIVE_LAYER_IDS.delete("test-flow");
  });

  it("dispatches one click to the highest-priority overlay with a hit", () => {
    const { map, state } = createMap();
    state.addLayer("test-incident");
    state.addLayer("test-flow");
    state.setHits("test-incident", [feature("incident")]);
    state.setHits("test-flow", [feature("flow")]);
    const incident = vi.fn();
    const flow = vi.fn();

    const unregisterFlow = registerMapOverlayInteraction(map, {
      id: "flow",
      layerIds: ["test-flow"],
      priority: 10,
      onClick: flow,
    });
    const unregisterIncident = registerMapOverlayInteraction(map, {
      id: "incident",
      layerIds: ["test-incident"],
      priority: 20,
      onClick: incident,
    });

    state.emit("click", event());
    expect(incident).toHaveBeenCalledTimes(1);
    expect(flow).not.toHaveBeenCalled();
    const firstCall = incident.mock.calls[0]?.[0] as MapOverlayInteractionEvent | undefined;
    expect(firstCall?.features).toEqual([feature("incident")]);

    unregisterIncident();
    state.emit("click", event());
    expect(flow).toHaveBeenCalledTimes(1);

    unregisterFlow();
    expect(state.handlerCount("click")).toBe(0);
    expect(INTERACTIVE_LAYER_IDS.has("test-incident")).toBe(false);
    expect(INTERACTIVE_LAYER_IDS.has("test-flow")).toBe(false);
  });

  it("arbitrates the shared pointer cursor and clears it on map leave", async () => {
    const { map, state } = createMap();
    state.addLayer("test-flow");
    const unregister = registerMapOverlayInteraction(map, {
      id: "flow",
      layerIds: ["test-flow"],
      priority: 10,
      onClick: vi.fn(),
    });

    state.setHits("test-flow", [feature("flow")]);
    state.emit("mousemove", event());
    expect(state.getCanvasContainer().style.cursor).toBe("pointer");

    state.setHits("test-flow", []);
    state.emit("mousemove", event());
    await nextFrame();
    expect(state.getCanvasContainer().style.cursor).toBe("");

    state.setHits("test-flow", [feature("flow")]);
    state.emit("mousemove", event());
    await nextFrame();
    state.emit("mouseout", {});
    expect(state.getCanvasContainer().style.cursor).toBe("");

    unregister();
  });

  it("answers hover for content MapLibre cannot query through a custom hit test", async () => {
    const { map, state } = createMap();
    state.addLayer("test-flow");
    let modelUnderPointer = false;
    const hitTest = vi.fn(() => modelUnderPointer);
    const modelHover = vi.fn();
    const unregisterModel = registerMapOverlayInteraction(map, {
      id: "model",
      layerIds: ["test-model"],
      priority: 0,
      hitTest,
      onHover: modelHover,
    });
    const unregisterFlow = registerMapOverlayInteraction(map, {
      id: "flow",
      layerIds: ["test-flow"],
      priority: 10,
      onClick: vi.fn(),
    });

    state.emit("mousemove", event());
    expect(state.getCanvasContainer().style.cursor).toBe("");

    modelUnderPointer = true;
    state.emit("mousemove", event());
    await nextFrame();
    expect(hitTest).toHaveBeenLastCalledWith(event().point);
    expect(state.getCanvasContainer().style.cursor).toBe("pointer");
    expect(modelHover).toHaveBeenLastCalledWith([], event());

    // A rendered overlay of higher priority above the model owns the hover.
    state.setHits("test-flow", [feature("flow")]);
    state.emit("mousemove", event());
    await nextFrame();
    expect(modelHover).toHaveBeenLastCalledWith(null, event());

    unregisterFlow();
    unregisterModel();
  });

  it("reports hover to the winning overlay and null to the others on every move", async () => {
    const { map, state } = createMap();
    state.addLayer("test-incident");
    state.addLayer("test-flow");
    const incidentHover = vi.fn();
    const flowHover = vi.fn();
    const unregisterFlow = registerMapOverlayInteraction(map, {
      id: "flow",
      layerIds: ["test-flow"],
      priority: 10,
      onClick: vi.fn(),
      onHover: flowHover,
    });
    const unregisterIncident = registerMapOverlayInteraction(map, {
      id: "incident",
      layerIds: ["test-incident"],
      priority: 20,
      onClick: vi.fn(),
      onHover: incidentHover,
    });

    state.setHits("test-flow", [feature("flow")]);
    state.emit("mousemove", event());
    expect(flowHover).toHaveBeenLastCalledWith([feature("flow")], event());
    expect(incidentHover).toHaveBeenLastCalledWith(null, event());

    state.setHits("test-incident", [feature("incident")]);
    state.emit("mousemove", event());
    await nextFrame();
    expect(flowHover).toHaveBeenLastCalledWith(null, event());
    expect(incidentHover).toHaveBeenLastCalledWith([feature("incident")], event());

    state.emit("mouseout", {});
    expect(incidentHover).toHaveBeenLastCalledWith(null, undefined);
    expect(flowHover).toHaveBeenLastCalledWith(null, undefined);

    unregisterIncident();
    unregisterFlow();
  });

  it("gives a cursor-only overlay the pointer but neither clicks nor the interactive registry", () => {
    const { map, state } = createMap();
    state.addLayer("test-poi");
    state.addLayer("test-flow");
    state.setHits("test-poi", [feature("poi")]);
    state.setHits("test-flow", [feature("flow")]);
    const flow = vi.fn();
    const unregisterPoi = registerMapOverlayInteraction(map, {
      id: "poi",
      layerIds: ["test-poi"],
      priority: 50,
    });
    const unregisterFlow = registerMapOverlayInteraction(map, {
      id: "flow",
      layerIds: ["test-flow"],
      priority: 10,
      onClick: flow,
    });
    expect(INTERACTIVE_LAYER_IDS.has("test-poi")).toBe(false);

    state.emit("mousemove", event());
    expect(state.getCanvasContainer().style.cursor).toBe("pointer");
    state.emit("click", event());
    expect(flow).toHaveBeenCalledTimes(1);

    unregisterFlow();
    unregisterPoi();
    INTERACTIVE_LAYER_IDS.delete("test-poi");
  });

  it("clears only a pointer cursor it set itself", async () => {
    const { map, state } = createMap();
    state.addLayer("test-flow");
    const unregister = registerMapOverlayInteraction(map, {
      id: "flow",
      layerIds: ["test-flow"],
      priority: 10,
      onClick: vi.fn(),
    });
    // Another handler (basemap POIs) shows the pointer over its own features.
    state.getCanvasContainer().style.cursor = "pointer";
    state.emit("mousemove", event());
    expect(state.getCanvasContainer().style.cursor).toBe("pointer");

    state.setHits("test-flow", [feature("flow")]);
    state.emit("mousemove", event());
    await nextFrame();
    state.setHits("test-flow", []);
    state.emit("mousemove", event());
    await nextFrame();
    expect(state.getCanvasContainer().style.cursor).toBe("");
    unregister();
  });

  it("keeps hover and the cursor when the pointer moves onto a marker inside the map", () => {
    const { map, state } = createMap();
    const marker = { nodeType: 1 };
    const container = map.getCanvasContainer() as unknown as {
      contains?: (node: unknown) => boolean;
    };
    container.contains = (node) => node === marker;
    state.addLayer("test-flow");
    state.setHits("test-flow", [feature("flow")]);
    const onHover = vi.fn();
    const unregister = registerMapOverlayInteraction(map, {
      id: "flow",
      layerIds: ["test-flow"],
      priority: 10,
      onClick: vi.fn(),
      onHover,
    });
    state.emit("mousemove", event());
    onHover.mockClear();

    state.emit("mouseout", { originalEvent: { relatedTarget: marker } });
    expect(onHover).not.toHaveBeenCalled();
    expect(state.getCanvasContainer().style.cursor).toBe("pointer");

    state.emit("mouseout", { originalEvent: { relatedTarget: null } });
    expect(onHover).toHaveBeenLastCalledWith(null, undefined);
    expect(state.getCanvasContainer().style.cursor).toBe("");
    unregister();
  });

  it("does not report hover to an overlay after it unregisters", () => {
    const { map, state } = createMap();
    state.addLayer("test-flow");
    state.addLayer("test-incident");
    const flowHover = vi.fn();
    const unregisterFlow = registerMapOverlayInteraction(map, {
      id: "flow",
      layerIds: ["test-flow"],
      priority: 10,
      onClick: vi.fn(),
      onHover: flowHover,
    });
    const unregisterIncident = registerMapOverlayInteraction(map, {
      id: "incident",
      layerIds: ["test-incident"],
      priority: 20,
      onClick: vi.fn(),
    });
    state.setHits("test-flow", [feature("flow")]);
    state.emit("mousemove", event());
    flowHover.mockClear();

    unregisterFlow();
    state.setHits("test-incident", [feature("incident")]);
    state.emit("mousemove", event());
    state.emit("mouseout", {});
    expect(flowHover).not.toHaveBeenCalled();

    unregisterIncident();
  });

  it("replaces only the currently owned popup", () => {
    const { map } = createMap();
    const first = { addTo: vi.fn(), remove: vi.fn() };
    const second = { addTo: vi.fn(), remove: vi.fn() };

    replaceMapOverlayPopup(map, first as never);
    replaceMapOverlayPopup(map, second as never);
    expect(first.remove).toHaveBeenCalledTimes(1);
    expect(second.addTo).toHaveBeenCalledWith(map);

    removeMapOverlayPopup(map, first as never);
    expect(second.remove).not.toHaveBeenCalled();
    removeMapOverlayPopup(map, second as never);
    expect(second.remove).toHaveBeenCalledTimes(1);
  });

  it("skips queryRenderedFeatures during pointer drags and clears active hover once", () => {
    const { map, state } = createMap();
    state.addLayer("test-flow");
    state.setHits("test-flow", [feature("flow")]);
    const qrfSpy = vi.spyOn(state, "queryRenderedFeatures");
    const onHover = vi.fn();
    const unregister = registerMapOverlayInteraction(map, {
      id: "flow",
      layerIds: ["test-flow"],
      priority: 10,
      onClick: vi.fn(),
      onHover,
    });

    state.emit("mousemove", event({ originalEvent: { buttons: 0 } as MouseEvent }));
    expect(state.getCanvasContainer().style.cursor).toBe("pointer");
    expect(qrfSpy).toHaveBeenCalledTimes(1);
    qrfSpy.mockClear();
    onHover.mockClear();

    for (let i = 0; i < 10; i++) {
      state.emit("mousemove", event({ originalEvent: { buttons: 1 } as MouseEvent }));
    }
    expect(qrfSpy).not.toHaveBeenCalled();
    expect(state.getCanvasContainer().style.cursor).toBe("");
    expect(onHover).toHaveBeenCalledTimes(1);
    expect(onHover).toHaveBeenCalledWith(null, undefined);

    unregister();
  });

  it("ends a hover when the pointer leaves the overlay just before the camera moves", async () => {
    const { map, state } = createMap();
    const features = [feature("flow")];
    state.addLayer("test-flow");
    state.setHits("test-flow", features);
    const onHover = vi.fn();
    const unregister = registerMapOverlayInteraction(map, {
      id: "flow",
      layerIds: ["test-flow"],
      priority: 10,
      onHover,
    });

    state.emit("mousemove", event());
    expect(onHover).toHaveBeenLastCalledWith(features, expect.anything());
    state.setHits("test-flow", []);
    state.emit("mousemove", event());
    state.emit("movestart", {});
    await nextFrame();

    expect(onHover).toHaveBeenLastCalledWith(null, expect.anything());
    expect(state.getCanvasContainer().style.cursor).toBe("");
    unregister();
  });

  it("coalesces burst mousemoves within a frame to one trailing rAF check and cancels on mouseout", () => {
    const { map, state } = createMap();
    state.addLayer("test-flow");
    const qrfSpy = vi.spyOn(state, "queryRenderedFeatures");
    const onHover = vi.fn();
    const unregister = registerMapOverlayInteraction(map, {
      id: "flow",
      layerIds: ["test-flow"],
      priority: 10,
      onClick: vi.fn(),
      onHover,
    });

    const rafCallbacks: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    let nextId = 1;
    const activeRafs = new Map<number, FrameRequestCallback>();
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextId++;
      activeRafs.set(id, cb);
      rafCallbacks.push(cb);
      return id;
    });
    globalThis.cancelAnimationFrame = vi.fn((id: number) => {
      activeRafs.delete(id);
    });
    const flushFrame = () => {
      const batch = [...activeRafs.values()];
      activeRafs.clear();
      for (const cb of batch) cb(16);
    };

    try {
      // Burst of 5 events in one frame: event 1 runs immediately (leading), events 2..5 coalesce.
      for (let i = 1; i <= 5; i++) {
        state.emit("mousemove", event({ point: { x: i * 10, y: 20 } as MapMouseEvent["point"] }));
      }
      expect(qrfSpy).toHaveBeenCalledTimes(1);
      expect(qrfSpy).toHaveBeenLastCalledWith({ x: 10, y: 20 }, { layers: ["test-flow"] });

      // Next animation frame executes only the latest (5th) event once.
      flushFrame();
      expect(qrfSpy).toHaveBeenCalledTimes(2);
      expect(qrfSpy).toHaveBeenLastCalledWith({ x: 50, y: 20 }, { layers: ["test-flow"] });

      // Trailing frame with no more moves leaves window idle.
      flushFrame();
      expect(qrfSpy).toHaveBeenCalledTimes(2);

      // Leaving the map cancels the queued trailing event.
      qrfSpy.mockClear();
      state.emit("mousemove", event({ point: { x: 3, y: 3 } as MapMouseEvent["point"] }));
      state.emit("mousemove", event({ point: { x: 4, y: 4 } as MapMouseEvent["point"] }));
      expect(qrfSpy).toHaveBeenCalledTimes(1);
      state.emit("mouseout", {});
      flushFrame();
      expect(qrfSpy).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
      unregister();
    }
  });
});
