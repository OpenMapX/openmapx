import type { EvChargeStop, Route } from "@openmapx/core";
import type { DrawnDirectionsRoutes } from "@/integration-api/map/useDrawnDirectionsRoutes";
import { createFakeMap, type FakeMap } from "@/test/fakeMap";

export function drawnRoutes<T extends Pick<Route, "geometry" | "distance" | "duration">>(
  routes: T[],
): Omit<DrawnDirectionsRoutes, "routes"> & { routes: T[] } {
  return {
    routes,
    activeRouteIndex: 0,
    provider: "routing-valhalla",
    mode: "driving",
    isEvMode: false,
    evStops: [],
    navigating: false,
  };
}

export function createRouteLayerFixture() {
  const fake = createFakeMap({
    styleLoaded: true,
    project: ([lng, lat]) => ({
      x: 100 + (lng - 8) * 20000,
      y: 100 + (lat - 50) * 20000,
    }),
    baseLayers: [{ id: "place-labels", type: "symbol" }],
  });
  const drawn = drawnRoutes([
    {
      geometry: [
        [8, 50],
        [8, 50.02],
      ],
      distance: 2000,
      duration: 100,
      contributors: [{ sourceId: "a", name: "A", attributionText: "A notice" }],
    },
    {
      geometry: [
        [8, 50],
        [8.02, 50],
      ],
      distance: 2000,
      duration: 120,
      contributors: [{ sourceId: "b", name: "B", attributionText: "B notice" }],
    },
  ]);
  return { fake, drawn };
}

export function alternativeClick() {
  return {
    point: { x: 100, y: 100 },
    lngLat: { lng: 8.01, lat: 50 },
    originalEvent: new MouseEvent("click"),
    features: [{ properties: { routeIndex: 1 } }],
  };
}

export function createChargeStop(): EvChargeStop {
  const position = { sourceId: "position", name: "Pin position" };
  const status = { sourceId: "status", name: "Pin status" };
  const hidden = { sourceId: "model", name: "Hidden model" };
  return {
    station: {
      id: "charger",
      name: "Charger",
      coordinates: [8, 50],
      contributors: [position],
      fieldContributors: { id: [position], name: [position], coordinates: [position] },
    },
    connector: "ccs2",
    powerKw: 150,
    arriveSocPct: 20,
    departSocPct: 80,
    chargeSeconds: 100,
    addedKwh: 40,
    availability: { available: 1, total: 1 },
    attributions: [],
    contributors: [position, status, hidden],
    fieldContributors: {
      "station.coordinates": [position],
      availability: [status],
      chargeSeconds: [hidden],
    },
  };
}

// Click tests need the canvas event path. Pill accessibility tests query the document.
export function routeMarker(
  container: (map: FakeMap["map"]) => HTMLElement = (map) => map.getCanvasContainer(),
) {
  return class {
    constructor(private options: { element: HTMLElement }) {}
    setLngLat(coords: [number, number]) {
      this.options.element.dataset.lngLat = coords.join(",");
      return this;
    }
    addTo(map: FakeMap["map"]) {
      container(map).append(this.options.element);
      return this;
    }
    remove() {
      this.options.element.remove();
    }
  };
}
