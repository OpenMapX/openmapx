import { ALERT_DISPLAY_MAX_AGE_MS } from "@openmapx/core";
import type { MapGeoJSONFeature } from "maplibre-gl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerMapOverlayInteraction } from "@/integration-api/map/mapInteractionArbiter";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { act, createFakeMap, type FakeMap, render, waitFor } from "@/test";
import { ALL_SEVERITIES, useWeatherAlertStore } from "./store";

/** How far the server's clock is ahead of this device's. */
const clock = vi.hoisted(() => ({ ahead: 0 }));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  serverNow: () => Date.now() + clock.ahead,
}));
const mapContext = vi.hoisted(() => ({ mapRef: { current: null as FakeMap["map"] | null } }));

vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef: mapContext.mapRef, mapReady: true, styleVersion: 0 }),
}));
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useOptionalEnv: () => undefined,
  useEnv: () => ({ apiUrl: "https://api.test" }),
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
}));
const popups = vi.hoisted(() => ({ open: 0, html: "", at: [] as unknown }));
vi.mock("maplibre-gl", () => ({
  Popup: class {
    private shown = false;
    setLngLat(at: unknown) {
      popups.at = at;
      return this;
    }
    setHTML(html: string) {
      popups.html = html;
      return this;
    }
    addTo() {
      this.shown = true;
      popups.open++;
      return this;
    }
    remove() {
      if (this.shown) popups.open--;
      this.shown = false;
      return this;
    }
  },
}));

import { WeatherAlertLayer } from "./map-layer";

const SOURCE_ID = "openmapx-weather-alerts-source";
const T = Date.parse("2026-10-09T12:00:00Z");

function feature(id: string, expires: string | null) {
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: [8, 50] },
    properties: { id, severity: "Severe", geometryType: "point", expires },
  };
}

const ALERTS = {
  type: "FeatureCollection",
  features: [
    feature("current", "2026-10-09T18:00:00Z"),
    feature("open-ended", null),
    feature("ended", "2026-10-09T11:59:00Z"),
  ],
  sources: ["eu-meteoalarm-alerts"],
};

let fake: FakeMap;
let now = T;
let answer: () => Response;

const drawn = () =>
  (
    fake.state.sources.get(SOURCE_ID)?.data as
      | { features: { properties: { id: string } }[] }
      | undefined
  )?.features.map((f) => f.properties.id);

beforeEach(() => {
  popups.open = 0;
  clock.ahead = 0;
  fake = createFakeMap({ styleLoaded: true });
  mapContext.mapRef.current = fake.map;
  now = T;
  useMapAttributionStore.setState({ byLayer: {} });
  vi.spyOn(Date, "now").mockImplementation(() => now);
  answer = () => new Response(JSON.stringify(ALERTS), { status: 200 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => answer()),
  );
  useWeatherAlertStore.setState({
    layerVisible: true,
    alertCount: 0,
    unavailable: false,
    activeSeverities: new Set(ALL_SEVERITIES),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function changeVisibility() {
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

function clickMap() {
  fake.emit("click", {
    point: { x: 0, y: 0 },
    lngLat: { lng: 8, lat: 50 },
    originalEvent: new MouseEvent("click"),
  });
}

describe("WeatherAlertLayer freshness", () => {
  it("drops the alerts whose expiry passed when it draws them", async () => {
    render(<WeatherAlertLayer />);
    await waitFor(() => expect(drawn()).toEqual(["current", "open-ended"]));
    expect(useWeatherAlertStore.getState().alertCount).toBe(2);
  });

  it("goes by the server's clock, whatever this device's says", async () => {
    clock.ahead = 3_600_000;
    answer = () =>
      Response.json({
        ...ALERTS,
        features: [
          feature("over", new Date(T + 1_800_000).toISOString()),
          feature("current", new Date(T + 3_630_000).toISOString()),
        ],
      });
    const timers = vi.spyOn(globalThis, "setTimeout");
    render(<WeatherAlertLayer />);
    await waitFor(() => expect(drawn()).toEqual(["current"]));
    // Its time is up in half a minute, not in an hour.
    expect(timers.mock.calls.map(([, delay]) => delay)).toContain(30_000);
    now = T + 30_000;
    act(() => {
      fake.setRenderedFeatures("openmapx-weather-alerts-points", [
        feature("current", new Date(T + 3_630_000).toISOString()),
      ] as never);
      clickMap();
    });
    expect(popups.open).toBe(0);
  });

  it("keeps the last alerts through a failed refresh while they are recent", async () => {
    render(<WeatherAlertLayer />);
    await waitFor(() => expect(drawn()).toEqual(["current", "open-ended"]));

    now = T + ALERT_DISPLAY_MAX_AGE_MS - 1_000;
    answer = () => new Response("{}", { status: 503 });
    changeVisibility();
    await waitFor(() => expect(useWeatherAlertStore.getState().unavailable).toBe(true));
    expect(drawn()).toEqual(["current", "open-ended"]);
  });

  it("clears the layer once its last successful load is older than the bound", async () => {
    render(<WeatherAlertLayer />);
    await waitFor(() => expect(drawn()).toEqual(["current", "open-ended"]));

    now = T + ALERT_DISPLAY_MAX_AGE_MS + 1_000;
    answer = () => new Response("{}", { status: 503 });
    changeVisibility();
    await waitFor(() => expect(drawn()).toEqual([]));
    expect(useWeatherAlertStore.getState()).toMatchObject({ alertCount: 0, unavailable: true });
  });

  it("refreshes on its interval only while the page is visible", async () => {
    const started = vi.spyOn(globalThis, "setInterval");
    const stopped = vi.spyOn(globalThis, "clearInterval");
    render(<WeatherAlertLayer />);
    await waitFor(() => expect(drawn()).toEqual(["current", "open-ended"]));
    const refreshes = () =>
      started.mock.results.filter((_, i) => started.mock.calls[i]?.[1] === 120_000);
    expect(refreshes()).toHaveLength(1);

    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    changeVisibility();
    expect(stopped).toHaveBeenCalledWith(refreshes()[0]?.value);

    visibility.mockReturnValue("visible");
    changeVisibility();
    expect(refreshes()).toHaveLength(2);
  });

  it("clears the layer when the bound passes, with no refresh in between", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    render(<WeatherAlertLayer />);
    await waitFor(() => expect(drawn()).toEqual(["current", "open-ended"]));
    const clear = timers.mock.calls.find(([, delay]) => (delay ?? 0) > ALERT_DISPLAY_MAX_AGE_MS);
    expect(clear?.[1]).toBeLessThanOrEqual(ALERT_DISPLAY_MAX_AGE_MS + 1_000);
    const expire = clear?.[0] as () => void;

    now = T + ALERT_DISPLAY_MAX_AGE_MS + 1;
    act(() => {
      expire();
    });
    expect(drawn()).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("retires individual alerts at expiry without waiting for a refresh or extending the feed lifetime", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    answer = () =>
      Response.json({
        ...ALERTS,
        features: [
          feature("soon", new Date(T + 30_000).toISOString()),
          feature("later", new Date(T + 90_000).toISOString()),
          feature("open-ended", null),
        ],
      });
    render(<WeatherAlertLayer />);
    await waitFor(() => expect(drawn()).toEqual(["soon", "later", "open-ended"]));

    function advanceTo(time: number) {
      const timer = timers.mock.calls.find(([, delay]) => delay === time - now);
      expect(timer).toBeDefined();
      now = time;
      act(() => (timer?.[0] as () => void)());
    }
    advanceTo(T + 30_000);
    expect(drawn()).toEqual(["later", "open-ended"]);
    expect(useWeatherAlertStore.getState().alertCount).toBe(2);
    advanceTo(T + 90_000);
    expect(drawn()).toEqual(["open-ended"]);
    advanceTo(T + ALERT_DISPLAY_MAX_AGE_MS + 1);
    expect(drawn()).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refetches at once when the tab becomes visible", async () => {
    render(<WeatherAlertLayer />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(drawn()).toEqual(["current", "open-ended"]));
    changeVisibility();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  });

  it("closes an alert's popup once the alert expires or leaves the feed, or its severity is hidden", async () => {
    const soon = feature("soon", new Date(T + 60_000).toISOString());
    answer = () =>
      new Response(
        JSON.stringify({
          ...ALERTS,
          features: [soon, feature("dropped", null), feature("kept", null)],
        }),
      );
    render(<WeatherAlertLayer />);
    await waitFor(() => expect(drawn()).toEqual(["soon", "dropped", "kept"]));
    const click = (id: string) =>
      act(() => {
        fake.setRenderedFeatures("openmapx-weather-alerts-fill", [
          { ...feature(id, null), layer: { id: "openmapx-weather-alerts-fill" } } as never,
        ]);
        clickMap();
      });

    // The alert expires while its popup is open.
    click("soon");
    expect(popups.open).toBe(1);
    now = T + 61_000;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(drawn()).toEqual(["dropped", "kept"]);
    expect(popups.open).toBe(0);

    click("soon");
    expect(popups.open).toBe(0);

    // A refresh no longer carries the alert.
    click("dropped");
    expect(popups.open).toBe(1);
    answer = () => new Response(JSON.stringify({ ...ALERTS, features: [feature("kept", null)] }));
    changeVisibility();
    await waitFor(() => expect(drawn()).toEqual(["kept"]));
    expect(popups.open).toBe(0);

    click("dropped");
    expect(popups.open).toBe(0);

    // Its severity is switched off in the legend.
    click("kept");
    expect(popups.open).toBe(1);
    act(() => {
      useWeatherAlertStore.setState({ activeSeverities: new Set(["Minor"]) });
    });
    expect(popups.open).toBe(0);
    click("kept");
    expect(popups.open).toBe(0);
  });

  it.each([
    ["individual alert", 60_000],
    ["whole feed", ALERT_DISPLAY_MAX_AGE_MS + 1],
  ] as const)(
    "passes clicks through after the %s expires but before its timer runs",
    async (_, delay) => {
      const alert = feature("current", delay === 60_000 ? new Date(T + delay).toISOString() : null);
      answer = () => Response.json({ ...ALERTS, features: [alert] });
      render(<WeatherAlertLayer />);
      await waitFor(() => expect(drawn()).toEqual(["current"]));
      const underneath = vi.fn();
      const unregister = registerMapOverlayInteraction(fake.map, {
        id: "underneath",
        layerIds: ["underneath"],
        priority: 10,
        hitTest: () => true,
        onClick: underneath,
      });
      now = T + delay;
      act(() => {
        fake.setRenderedFeatures("openmapx-weather-alerts-points", [alert] as never);
        clickMap();
      });
      unregister();
      expect(popups.open).toBe(0);
      expect(underneath).toHaveBeenCalledOnce();
    },
  );

  it.each(["sent", "expires"])(
    "closes a popup when the %s field changes under the same alert ID",
    async (field) => {
      const original = feature("revised", new Date(T + 90_000).toISOString());
      const hit = {
        ...original,
        properties: {
          ...original.properties,
          sent: new Date(T - 5_000).toISOString(),
          title: "Original",
        },
      };
      answer = () => Response.json({ ...ALERTS, features: [hit] });
      render(<WeatherAlertLayer />);
      await waitFor(() => expect(drawn()).toEqual(["revised"]));
      fake.setRenderedFeatures("openmapx-weather-alerts-points", [hit] as never);
      act(clickMap);
      expect(popups.open).toBe(1);
      now += 1_000;
      const revised = {
        ...hit,
        properties: {
          ...hit.properties,
          title: "Revised",
          [field]: new Date(field === "sent" ? now : now + 60_000).toISOString(),
        },
      };
      answer = () => Response.json({ ...ALERTS, features: [revised] });
      changeVisibility();
      await waitFor(() => expect(useWeatherAlertStore.getState().lastUpdated).toBe(now));
      expect(popups.open).toBe(0);
      act(clickMap);
      if (field === "sent") expect(popups.open).toBe(0);
      else expect(popups.html).toContain("Revised");
    },
  );

  it("opens every alert of a spot in one popup, which closes once one of them is gone", async () => {
    const alert = (id: string, severity: string, expires: string | null) => {
      const { properties, ...rest } = feature(id, expires);
      return { ...rest, properties: { ...properties, title: `${id} alert`, severity } };
    };
    const wind = alert("wind", "Minor", new Date(T + 60_000).toISOString());
    const storm = alert("storm", "Severe", null);
    answer = () => new Response(JSON.stringify({ ...ALERTS, features: [wind, storm] }));
    render(<WeatherAlertLayer />);
    await waitFor(() => expect(drawn()).toEqual(["wind", "storm"]));
    act(() => {
      fake.setRenderedFeatures("openmapx-weather-alerts-fill", [wind, storm] as never);
      fake.setRenderedFeatures("openmapx-weather-alerts-outline", [wind] as never);
      clickMap();
    });
    const popup = document.createElement("div");
    popup.innerHTML = popups.html;
    const titles = popup.querySelectorAll(".omx-overlay-popup__title");
    expect([...titles].map((title) => title.textContent)).toEqual(["storm alert", "wind alert"]);
    expect(popups.open).toBe(1);

    now = T + 61_000;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(drawn()).toEqual(["storm"]);
    expect(popups.open).toBe(0);

    // MapLibre can still return hits from before the redraw.
    act(clickMap);
    expect(popups.open).toBe(1);
    expect(popups.html).toContain("storm alert");
    expect(popups.html).not.toContain("wind alert");
  });

  it("opens at a point alert, and where the user clicked for one with several points", async () => {
    popups.at = null;
    render(<WeatherAlertLayer />);
    await waitFor(() => expect(drawn()).toEqual(["current", "open-ended"]));
    const click = (geometry: object) =>
      act(() => {
        fake.setRenderedFeatures("openmapx-weather-alerts-points", [
          { ...feature("current", null), geometry },
        ] as never);
        fake.emit("click", {
          point: { x: 0, y: 0 },
          lngLat: { lng: 8.1, lat: 50.1 },
          originalEvent: new MouseEvent("click"),
        });
      });
    click({ type: "Point", coordinates: [8, 50] });
    expect(popups.at).toEqual([8, 50]);
    click({
      type: "MultiPoint",
      coordinates: [
        [8, 50],
        [9, 51],
      ],
    });
    expect(popups.at).toEqual([8.1, 50.1]);
  });

  it("shows the service as unavailable when the route answers 503 from the start", async () => {
    answer = () => new Response("{}", { status: 503 });
    render(<WeatherAlertLayer />);
    await waitFor(() => expect(useWeatherAlertStore.getState().unavailable).toBe(true));
    expect(drawn() ?? []).toEqual([]);
  });
});

it("captures per-feature receipts before last-good retention and keeps them through a failed refresh", async () => {
  const a = { sourceId: "a", name: "Captured A" };
  answer = () =>
    new Response(
      JSON.stringify({
        ...ALERTS,
        sources: ["a", "offscreen"],
        features: [
          {
            ...feature("a", null),
            properties: { ...feature("a", null).properties, contributors: [a], sources: ["a"] },
          },
        ],
      }),
    );
  render(<WeatherAlertLayer />);
  await waitFor(() => expect(drawn()).toEqual(["a"]));
  const data = fake.state.sources.get(SOURCE_ID)?.data as {
    features: { properties: Record<string, unknown> }[];
  };
  expect(JSON.parse(String(data.features[0]?.properties._mapAttributions))).toEqual([a]);
  now += 60_000;
  answer = () => new Response("{}", { status: 503 });
  changeVisibility();
  await waitFor(() => expect(useWeatherAlertStore.getState().unavailable).toBe(true));
  expect(
    (fake.state.sources.get(SOURCE_ID)?.data as typeof data).features[0]?.properties
      ._mapAttributions,
  ).toBe(data.features[0]?.properties._mapAttributions);
});

it("credits only rendered unexpired severity-filtered alerts during panning, worker lag and no idle", async () => {
  const supplied = (id: string, expires: string | null, severity = "Severe") => ({
    ...feature(id, expires),
    properties: {
      ...feature(id, expires).properties,
      severity,
      sources: [id],
      contributors: [{ sourceId: id, name: `Publisher ${id}` }],
    },
  });
  answer = () =>
    new Response(
      JSON.stringify({
        type: "FeatureCollection",
        sources: ["a", "b", "offscreen"],
        features: [
          supplied("a", new Date(T + 60_000).toISOString()),
          supplied("b", null),
          supplied("offscreen", null, "Minor"),
        ],
      }),
    );
  render(<WeatherAlertLayer />);
  await waitFor(() => expect(drawn()).toEqual(["a", "b", "offscreen"]));
  const data = fake.state.sources.get(SOURCE_ID)?.data as GeoJSON.FeatureCollection;
  const hits = (ids: string[]) => {
    fake.state.renderedFeatures.set(
      "openmapx-weather-alerts-points",
      data.features
        .filter((f) => ids.includes(String(f.properties?.id)))
        .map(
          (f) =>
            ({
              ...f,
              layer: { id: "openmapx-weather-alerts-points", type: "circle" },
            }) as MapGeoJSONFeature,
        ),
    );
    fake.emit("render");
  };
  const credits = () =>
    Object.values(useMapAttributionStore.getState().byLayer)
      .flat()
      .map((entry) => entry.fullHtml)
      .sort();
  act(() => hits(["a", "b"]));
  await waitFor(() => expect(credits()).toEqual(["Publisher a", "Publisher b"]));
  fake.state.styleLoaded = false; // A pending unrelated source never reaches idle.
  act(() => hits(["a"]));
  await waitFor(() => expect(credits()).toEqual(["Publisher a"]));
  now = T + 61_000;
  answer = () => new Response("{}", { status: 503 });
  changeVisibility();
  await waitFor(() => expect(drawn()).toEqual(["b", "offscreen"]));
  // The old worker snapshot still paints A until source processing catches up.
  expect(credits()).toEqual(["Publisher a"]);
  act(() => hits(["b"]));
  await waitFor(() => expect(credits()).toEqual(["Publisher b"]));
  act(() => hits([]));
  await waitFor(() => expect(credits()).toEqual([]));
});
