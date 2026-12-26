import { type CurrentWeather, useSettingsStore } from "@openmapx/core";
import { beforeEach, expect, it, vi } from "vitest";
import { createFakeMap, type FakeMap, render } from "@/test";

let fake: FakeMap;
const MAP_REF = {
  get current() {
    return fake.map;
  },
};
const FULL: CurrentWeather = {
  temperature: 20,
  feelsLike: 18,
  humidity: 60,
  pressure: 1012,
  windSpeed: 14,
  windDirection: 90,
  precipitation: 0,
  cloudCover: 40,
  weatherCode: 0,
  isDay: true,
  time: "2026-03-10T10:00:00Z",
};
const SPARSE: CurrentWeather = {
  temperature: 20,
  weatherCode: 0,
  time: "2026-03-10T10:00:00Z",
};
let current: CurrentWeather = FULL;

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => Object.assign((key: string) => key, { has: () => true }),
}));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useCurrentWeather: () => ({
    data: { current, location: [6, 51], source: "bright-sky", contributors: [] },
    isLoading: false,
  }),
  useWeatherForecast: () => ({ data: undefined, isError: false, fetchStatus: "idle" }),
}));
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef: MAP_REF, mapReady: true }),
}));

import { PlaceWeather } from "@/components/panels/place/PlaceWeather";
import { WeatherWidget } from "./WeatherWidget";

beforeEach(() => {
  fake = createFakeMap();
  current = FULL;
});

it("place weather shows each reported reading", () => {
  const { container } = render(<PlaceWeather lat={51} lng={6} />);
  expect(container).toHaveTextContent("feelsLike 18°C");
  expect(container).toHaveTextContent("windSpeed: 14 km/h E");
  expect(container).toHaveTextContent("humidity: 60%");
  expect(container).toHaveTextContent("pressure: 1012 hPa");
});

it.each([
  ["2026-03-10T04:00:00Z", "night"],
  ["2026-03-10T12:00:00Z", "day"],
])("place weather uses its coordinates for the icon at %s", (time, variant) => {
  current = { ...SPARSE, time };
  const { container } = render(<PlaceWeather lat={51} lng={6} />);
  expect(container.querySelector("img")).toHaveAttribute(
    "src",
    `/icons/meteocons/clear-${variant}-fill.svg`,
  );
});

it.each([
  ["2026-03-10T04:00:00Z", "night"],
  ["2026-03-10T12:00:00Z", "day"],
])("widget uses the requested coordinates for the icon at %s", (time, variant) => {
  fake = createFakeMap({ center: { lng: 6, lat: 51 }, zoom: 10 });
  current = { ...SPARSE, time };
  const { container } = render(<WeatherWidget />);
  expect(container.querySelector("img")).toHaveAttribute(
    "src",
    `/icons/meteocons/clear-${variant}-fill.svg`,
  );
});

it("widget keeps the weather request location when the map has moved elsewhere", () => {
  fake = createFakeMap({ center: { lng: 51, lat: 6 }, zoom: 10 });
  current = { ...SPARSE, time: "2026-03-10T04:00:00Z" };
  const { container } = render(<WeatherWidget />);
  expect(container.querySelector("img")).toHaveAttribute(
    "src",
    "/icons/meteocons/clear-night-fill.svg",
  );
});

it("place weather omits readings the provider did not report", () => {
  current = SPARSE;
  const { container: sparse } = render(<PlaceWeather lat={51} lng={6} />);
  for (const label of ["feelsLike", "windSpeed", "humidity", "pressure"]) {
    expect(sparse).not.toHaveTextContent(label);
  }
  expect(sparse).toHaveTextContent("20°C");
  expect(sparse.querySelector("img")).not.toBeNull();
});

it("widget shows only the humidity and wind it has", () => {
  const { container } = render(<WeatherWidget />);
  expect(container).toHaveTextContent("humidity: 60%windSpeed: 14 km/h E");
});

it.each([
  ["widget", <WeatherWidget key="widget" />],
  ["place weather", <PlaceWeather key="place" lat={51} lng={6} />],
])("%s converts metric readings for imperial settings", (_, view) => {
  useSettingsStore.setState({ units: "imperial" });
  try {
    const { container } = render(view);
    expect(container).toHaveTextContent("68°F");
    expect(container).toHaveTextContent("9 mph");
    expect(container).not.toHaveTextContent("°C");
    expect(container).not.toHaveTextContent("km/h");
  } finally {
    useSettingsStore.setState({ units: "metric" });
  }
});
it("widget omits humidity and wind the provider did not report", () => {
  current = { ...SPARSE, windSpeed: 9, windDirection: 180 };
  const { container, unmount } = render(<WeatherWidget />);
  expect(container).not.toHaveTextContent("humidity");
  expect(container).toHaveTextContent("windSpeed: 9 km/h S");
  unmount();

  current = SPARSE;
  const { container: sparse } = render(<WeatherWidget />);
  expect(sparse).not.toHaveTextContent("humidity");
  expect(sparse).not.toHaveTextContent("windSpeed");
  expect(sparse).toHaveTextContent("20°C");
});
