import { useNavigationStore } from "@openmapx/core";
import { buildAttributionPresentation } from "@openmapx/core/attribution";
import type { CarNativeToWebMessage, CarPreview, CarViewport } from "@openmapx/core/navigation";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { OPENMAPTILES_ATTRIBUTION, OSM_ATTRIBUTION } from "@/lib/baseMapAttributions";
import { createFakeMap } from "@/test";
import { CarCreditBand, carCreditModel, carFrame, createCreditReporter } from "./CarCreditBand";
import { CarMap } from "./CarMap";

const viewport: CarViewport = {
  v: 1,
  type: "car-viewport",
  width: 800,
  height: 480,
  stable: { top: 10, left: 10, right: 10, bottom: 10 },
  visible: { top: 24, left: 18, right: 5, bottom: 20 },
  dark: false,
};
const receipt = (name: string) => ({
  name,
  sourceId: name,
  licensing: {
    version: 1 as const,
    bindings: [
      {
        scope: "data" as const,
        subject: "Routes",
        license: { kind: "spdx" as const, expression: "CC0-1.0" },
      },
    ],
  },
});
const preview: CarPreview = {
  v: 1,
  type: "car-preview",
  planId: "p",
  selected: 1,
  routes: [
    {
      coordinates: [
        [1, 2],
        [3, 4],
      ],
      contributors: [receipt("Route A")],
    },
    {
      coordinates: [
        [1, 2],
        [3, 4],
        [4, 5],
      ],
      contributors: [receipt("Envelope")],
      fieldContributors: { label: [receipt("B label")] },
      geometryContributors: [
        { startIndex: 0, endIndex: 1, contributors: [receipt("West")] },
        { startIndex: 1, endIndex: 2, contributors: [receipt("East")] },
      ],
    },
  ],
};
const probe: Extract<CarNativeToWebMessage, { type: "car-credit-probe" }> = {
  v: 1,
  type: "car-credit-probe",
  documentGeneration: 1,
  probeId: 2,
  planId: "p",
  selected: 1,
  viewportRevision: 8,
};
const style = {
  "native-basemap:1": [OSM_ATTRIBUTION, OPENMAPTILES_ATTRIBUTION].map((r) =>
    buildAttributionPresentation(r, "map"),
  ),
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe("car presentation", () => {
  it("measures the current badge supplier only on the active surface", () => {
    const model = carCreditModel(style, preview, () => undefined, false, false, [
      receipt("Limit source"),
    ]);
    expect(model.base.text).toContain("Limit source");
    expect(model.preview.text).not.toContain("Limit source");
    expect(model.start.text).not.toContain("Limit source");
  });
  it("rejects a changed grant until its added software notice has static approval", () => {
    const source = structuredClone(OPENMAPTILES_ATTRIBUTION);
    const code = source.licensing?.bindings.find((b) => b.scope === "software");
    if (!code) throw new Error("Missing software binding");
    code.notice = "Show this additional notice";
    const band = carCreditModel(
      { style: [buildAttributionPresentation(source, "map")] },
      null,
      () => undefined,
      false,
    ).base;
    expect(band.text).toBeNull();
  });
  it.each([false, true])(
    "keeps installed style, displayed spans and labels, active trip=%s",
    async (active) => {
      const layers = {
        ...style,
        ...(active
          ? {
              "rendered:nav-route::n": [
                buildAttributionPresentation(receipt("Current trip"), "map"),
              ],
            }
          : {}),
        traffic: [buildAttributionPresentation(receipt("Flow"), "map")],
      };
      const model = carCreditModel(layers, preview, () => undefined, false);
      expect(model.preview.text).toContain("© OpenMapTiles");
      expect(model.preview.text).not.toContain("BSD-3-Clause");
      expect(model.preview.text).toContain("https://creativecommons.org/licenses/by/4.0/");
      expect(model.preview.text).toContain("https://opendatacommons.org/licenses/odbl/1-0/");
      expect(model.preview.text).toContain("https://openmaptiles.org/");
      expect(model.preview.text).toContain("https://www.openstreetmap.org/copyright");
      expect(model.preview.text).toContain("Flow");
      expect(model.preview.text?.includes("Current trip")).toBe(active);
      expect(model.preview.text).toContain("Route A");
      expect(model.preview.text).toContain("B label");
      expect(model.preview.text).toContain("West");
      expect(model.preview.text).toContain("East");
      expect(model.preview.text).not.toContain("Envelope");
      expect(model.start.text).not.toContain("Current trip");
      expect(model.start.text).not.toContain("B label");
      expect(model.start.text).toContain("West");
      expect(model.start.text).not.toContain("Route A");
      const measure = vi.fn();
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(18, 410, 694, 50),
      );
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe() {}
          disconnect() {}
        },
      );
      const view = render(
        <CarCreditBand band={model.preview} viewport={viewport} visible onMeasure={measure} />,
      );
      await waitFor(() => expect(measure).toHaveBeenLastCalledWith(50));
      expect(view.container.querySelector("a")).toBeNull();
      expect(view.container.textContent).toContain("https://openmaptiles.org/");
      view.unmount();
    },
  );
  it("refuses an unavailable required logo and measures literal logo destinations only after decode", async () => {
    const withBrand = buildAttributionPresentation(receipt("Agency"), "map");
    withBrand.logos = ["tdx"];
    const layers = { ...style, agency: [withBrand] };
    expect(carCreditModel(layers, preview, () => undefined, false).preview.text).toBeNull();
    const model = carCreditModel(
      layers,
      preview,
      (ref) =>
        ref === "tdx"
          ? { src: "/attribution/tdx.png", name: "Agency", href: "https://example.com/" }
          : undefined,
      false,
    );
    expect(model.preview.text).toContain("https://example.com/");
    const measure = vi.fn();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(18, 410, 694, 50),
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const decode = vi.fn(async () => {
      throw Error("broken");
    });
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      value: decode,
      configurable: true,
    });
    const view = render(
      <CarCreditBand band={model.preview} viewport={viewport} visible onMeasure={measure} />,
    );
    await waitFor(() => expect(measure).toHaveBeenLastCalledWith(null));
    expect(decode).toHaveBeenCalled();
    expect(view.container.querySelector("a")).toBeNull();
    view.unmount();
    Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
  });
  it("rejects one-pixel shortfalls after the band, speed, clearance and margin", () => {
    const speed = { width: 164, height: 84 };
    // 24 + 20 host, 40 notice, 12 clearance, 84 speed, 8 per edge, 48 puck.
    const exact = { ...viewport, height: 244 };
    expect(carFrame(exact, 40, speed)).toMatchObject({ left: 18, right: 88, top: 24, bottom: 156 });
    expect(carFrame({ ...exact, height: 243 }, 40, speed)).toBeNull();
    expect(carFrame({ ...viewport, width: 281 }, 40, speed)).toBeNull();
    expect(carFrame({ ...viewport, width: 282 }, 40, speed)).not.toBeNull();
  });
  it("invalidates a positive before rearming and never sends another positive for a refused probe", () => {
    const send = vi.fn();
    const reporter = createCreditReporter(send);
    reporter.update(probe, preview, true);
    expect(send).toHaveBeenLastCalledWith({
      ...probe,
      type: "car-credit-status",
      creditRevision: 1,
      fits: true,
    });
    reporter.invalidate();
    expect(send).toHaveBeenLastCalledWith({
      ...probe,
      type: "car-credit-status",
      creditRevision: 1,
      fits: false,
    });
    reporter.update(probe, preview, true);
    expect(send).toHaveBeenLastCalledWith({
      ...probe,
      type: "car-credit-changed",
      creditRevision: 2,
    });
    reporter.update({ ...probe, probeId: 3 }, preview, true);
    expect(send).toHaveBeenLastCalledWith({
      ...probe,
      probeId: 3,
      type: "car-credit-status",
      creditRevision: 2,
      fits: true,
    });
    reporter.update({ ...probe, probeId: 4, selected: 0 }, preview, true);
    expect(send).toHaveBeenCalledTimes(4);
  });
});

const context = vi.hoisted(() => ({
  mapRef: { current: null as ReturnType<typeof createFakeMap>["map"] | null },
  mapReady: true,
  styleVersion: 1,
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => context }));
vi.mock("@/components/map/MapCanvas", () => ({ MapCanvas: () => <div data-testid="surface" /> }));
vi.mock("@/components/map/BaseAttributions", () => ({ BaseAttributions: () => null }));
vi.mock("@/components/map/ContextualOverlays", () => ({ ContextualOverlays: () => null }));
vi.mock("@/components/map/layers/NavigationRouteLayer", () => ({
  NavigationRouteLayer: () => null,
}));
vi.mock("@/components/map/layers/RouteTrafficLayer", () => ({ RouteTrafficLayer: () => null }));
vi.mock("@integrations/overlay-traffic-flow/map-layer", () => ({ TrafficFlowLayer: () => null }));
vi.mock("@integrations/road-conditions/map-layer", () => ({ RoadConditionsLayer: () => null }));
vi.mock("@/lib/navigation/useNavCamera", () => ({ useNavCamera: () => {} }));
vi.mock("./useCarPositionMarker", () => ({ useCarPositionMarker: () => {} }));
vi.mock("@/lib/useAttributionLogoAssets", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/useAttributionLogoAssets")>();
  const resolve = () => undefined;
  return { ...original, useAttributionLogoAssets: () => resolve };
});
vi.mock("@mui/material/styles", async (importOriginal) => {
  const original = await importOriginal<typeof import("@mui/material/styles")>();
  const setMode = () => {};
  return { ...original, useColorScheme: () => ({ setMode }) };
});

it.each([false, true])(
  "stages the rendered preview until its receipts fit and revokes before replacement, active=%s",
  async (active) => {
    const fake = createFakeMap({ project: ([x, y]) => ({ x: 100 * x, y: 70 * y }) });
    fake.map.resize = () => fake.map;
    fake.map.isSourceLoaded = () => true;
    context.mapRef.current = fake.map;
    const send = vi.fn();
    const frame = { current: viewport.stable };
    const current = {
      ...preview,
      selected: 0,
      routes: [
        {
          coordinates: [
            [1, 2],
            [3, 4],
          ] as [number, number][],
          contributors: [receipt("Old route")],
        },
      ],
    };
    const props = {
      viewport,
      preview: current,
      probe: { ...probe, selected: 0 },
      position: null,
      units: "metric" as const,
      send,
      error: vi.fn(),
      frame,
    };
    useNavigationStore.setState({ cameraMode: "overview", status: active ? "navigating" : "idle" });
    useMapAttributionStore.setState({
      byLayer: {
        ...style,
        ...(active
          ? {
              "rendered:nav-route::n": [
                buildAttributionPresentation(receipt("Current trip"), "map"),
              ],
            }
          : {}),
      },
    });
    let creditWidth = 694;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.hasAttribute("data-car-credits")
        ? new DOMRect(18, 410, creditWidth, 50)
        : new DOMRect(18, 316, 164, 84);
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const view = render(<CarMap {...props} />);
    try {
      const surface = view.getByTestId("surface").parentElement;
      expect(surface?.style.visibility).toBe("hidden");
      expect(fake.map.getSource("car-preview")).toBeUndefined();
      await waitFor(() => expect(frame.current.bottom).toBe(70));
      act(() => fake.emit("render"));
      await waitFor(() =>
        expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ fits: true, probeId: 2 })),
      );
      expect(surface?.style.visibility).toBe("visible");
      expect(
        view.container.querySelector('[data-car-credits][aria-hidden="false"]')?.textContent,
      ).toContain("Old route");
      view.rerender(
        <CarMap
          {...props}
          preview={{
            ...current,
            routes: [
              {
                ...current.routes[0],
                coordinates: [
                  [1, 2],
                  [3, 4],
                ],
                contributors: [receipt("Replacement")],
              },
            ],
          }}
        />,
      );
      expect(surface?.style.visibility).toBe("hidden");
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ fits: false, probeId: 2 }));
      await waitFor(() => expect(frame.current.bottom).toBe(70));
      act(() => fake.emit("render"));
      await waitFor(() =>
        expect(send).toHaveBeenLastCalledWith(
          expect.objectContaining({ type: "car-credit-changed" }),
        ),
      );
      expect(
        view.container.querySelector('[data-car-credits][aria-hidden="false"]')?.textContent,
      ).toContain("Replacement");
      view.rerender(
        <CarMap
          {...props}
          preview={{
            ...current,
            routes: [
              {
                coordinates: [
                  [1, 2],
                  [3, 4],
                ],
                contributors: [{ ...receipt("Denied"), notes: "Require clickable link" }],
              },
            ],
          }}
          probe={{ ...probe, selected: 0, probeId: 3 }}
        />,
      );
      await waitFor(() =>
        expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ fits: false, probeId: 3 })),
      );
      expect(fake.map.getSource("car-preview")).toBeUndefined();
      act(() => fake.emit("render"));
      expect(surface?.style.visibility).toBe("visible");
      expect(useNavigationStore.getState().status).toBe(active ? "navigating" : "idle");
      if (active) expect(useNavigationStore.getState().cameraMode).toBe("follow");
      // A fresh start request cannot reuse the previous measurement, even when
      // an observer hasn't yet notified the renderer about lost clearance.
      view.rerender(<CarMap {...props} probe={{ ...props.probe, probeId: 4 }} />);
      await waitFor(() => expect(frame.current.bottom).toBe(70));
      act(() => fake.emit("render"));
      await waitFor(() =>
        expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ fits: true, probeId: 4 })),
      );
      creditWidth++;
      view.rerender(<CarMap {...props} probe={{ ...props.probe, probeId: 5 }} />);
      await waitFor(() =>
        expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ fits: false, probeId: 5 })),
      );
      expect(fake.map.getSource("car-preview")).toBeUndefined();
    } finally {
      view.unmount();
      useMapAttributionStore.setState({ byLayer: {} });
      useNavigationStore.setState({ status: "idle" });
    }
  },
);

it("fits and draws car alternatives together and labels the visible world copy", async () => {
  const fake = createFakeMap({
    center: { lng: -180, lat: 10 },
    project: ([lng, lat]) => ({ x: 350 + (lng + 180) * 1000, y: 200 - (lat - 10) * 100 }),
  });
  fake.map.resize = () => fake.map;
  fake.map.isSourceLoaded = () => true;
  context.mapRef.current = fake.map;
  useNavigationStore.setState({ cameraMode: "overview", status: "idle" });
  useMapAttributionStore.setState({ byLayer: style });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(18, 410, 180, 50),
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const routes = [
    {
      coordinates: [
        [179.75, 10],
        [-179.75, 10],
      ],
      contributors: [],
    },
    {
      coordinates: [
        [-179.99, 11],
        [-179.75, 11],
      ],
      contributors: [],
    },
  ] satisfies CarPreview["routes"];
  const view = render(
    <CarMap
      viewport={viewport}
      preview={{ v: 1, type: "car-preview", planId: "p", selected: 0, routes }}
      probe={null}
      position={null}
      units="metric"
      send={vi.fn()}
      error={vi.fn()}
      frame={{ current: viewport.stable }}
    />,
  );
  try {
    await waitFor(() => expect(fake.map.getSource("car-preview")).toBeDefined());
    const features = (id: string) =>
      (fake.state.sources.get(id)?.data as GeoJSON.FeatureCollection).features;
    expect.soft(fake.state.cameraTransitions.at(-1)?.options.bounds).toEqual([
      [179.75, 10],
      [180.25, 11],
    ]);
    expect.soft(features("car-preview").map((f) => f.geometry)).toEqual([
      {
        type: "LineString",
        coordinates: [
          [179.75, 10],
          [180.25, 10],
        ],
      },
      {
        type: "LineString",
        coordinates: [
          [180.01, 11],
          [180.25, 11],
        ],
      },
    ]);
    expect(features("car-preview-labels")).toContainEqual(
      expect.objectContaining({ geometry: { type: "Point", coordinates: [-180, 10] } }),
    );
    expect(routes[0]?.coordinates[1]).toEqual([-179.75, 10]);
  } finally {
    view.unmount();
    useMapAttributionStore.setState({ byLayer: {} });
    useNavigationStore.getState().clearTrip();
  }
});

it("shows and judges the speed of a trip by the receiver's current reading only", () => {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const { map } = createFakeMap();
  map.resize = () => map;
  context.mapRef.current = map;
  const trip = (mps: number | null) =>
    useNavigationStore.setState({
      // The estimate along the route goes on in a tunnel, where nothing is measured.
      progress: { snapped: [1, 2], speedMps: 30 } as never,
      measuredSpeed: mps === null ? null : { mps, atMs: Date.now() },
    });
  useNavigationStore.setState({
    status: "navigating",
    mode: "driving",
    currentSpeedLimit: 50,
    route: { geometry: [], carSpeedLimitContributors: [receipt("Limit source")] } as never,
  });
  trip(null);
  const view = render(
    <CarMap
      viewport={viewport}
      preview={null}
      probe={null}
      position={{ v: 1, type: "car-position", lng: 1, lat: 2, accuracy: 5, speedMps: 30 }}
      units="metric"
      send={vi.fn()}
      error={vi.fn()}
      frame={{ current: viewport.stable }}
    />,
  );
  // The limit's name says when the driver is too fast.
  const badges = () =>
    [...view.container.querySelectorAll('[role="img"]')]
      .filter((badge) => !badge.closest("[aria-hidden]"))
      .map((badge) => `${badge.getAttribute("aria-label")} ${badge.textContent}`);
  try {
    expect(badges()).toEqual(["navigation.speedLimit 50"]);
    act(() => trip(20));
    expect(badges()).toEqual([
      "navigation.speedLimitExceeded 50",
      "navigation.currentSpeed 72km/h",
    ]);
    act(() => vi.advanceTimersByTime(11_000));
    expect(badges()).toEqual(["navigation.speedLimit 50"]);
    act(() => trip(10));
    expect(badges()).toEqual(["navigation.speedLimit 50", "navigation.currentSpeed 36km/h"]);
  } finally {
    view.unmount();
    act(() => useNavigationStore.getState().clearTrip());
    vi.useRealTimers();
  }
});

it("revokes approval when a previously visible route loses its badge", () => {
  const send = vi.fn();
  const reporter = createCreditReporter(send);
  reporter.update(probe, preview, true);
  reporter.update(probe, preview, false);
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ fits: false, probeId: 2 }));
});

it("filters panned-out preview spans without dropping the intended start evidence", () => {
  const layers = {
    ...style,
    "rendered:car-preview::1": [buildAttributionPresentation(receipt("East"), "map")],
  };
  const model = carCreditModel(layers, preview, () => undefined, false, true);
  expect(model.preview.text).toContain("East");
  expect(model.preview.text).not.toContain("West");
  expect(model.start.text).toContain("West");
});

it("refuses static previews with an account-specific interactive service", () => {
  const layers = {
    ...style,
    weather: [buildAttributionPresentation(receipt("openweathermap"), "map")],
  };
  expect(carCreditModel(layers, preview, () => undefined, false).preview.text).toBeNull();
});
