import type { CurrentWeather } from "@openmapx/core";
import type { ContributingRecord } from "@openmapx/integration-framework";
import { beforeEach, expect, it, vi } from "vitest";
import { act, nth, render, screen } from "@/test";
import manifest from "../weather-open-meteo/manifest.json";
import { WeatherLegend } from "./legend";
import { useWeatherStore } from "./store";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => Object.assign((key: string) => key, { has: () => true }),
}));
vi.mock("@/integration-api/components/WeatherIcon", () => ({ WeatherIcon: () => null }));

const BASE: CurrentWeather = {
  temperature: 20,
  weatherCode: 0,
  isDay: true,
  time: "2026-03-10T10:00:00Z",
};

function renderWith(currentWeather: CurrentWeather) {
  useWeatherStore.setState({
    panelOpen: true,
    layerVisible: true,
    loading: false,
    currentWeather,
    currentWeatherContributors: [],
  });
  return render(<WeatherLegend />);
}

beforeEach(() => {
  useWeatherStore.setState({ currentWeather: null });
});

it("shows every reading the provider reported", () => {
  const { container } = renderWith({
    ...BASE,
    feelsLike: 18,
    windSpeed: 14,
    humidity: 60,
    pressure: 1012,
    cloudCover: 40,
  });
  expect(container).toHaveTextContent("feelsLike 18°C");
  expect(container).toHaveTextContent("windSpeed: 14 km/h, humidity: 60%");
  expect(container).toHaveTextContent("pressure: 1012 hPa, cloudCover: 40%");
});

it("omits readings the provider did not report instead of showing zero", () => {
  const { container } = renderWith({ ...BASE, humidity: 60, cloudCover: 40 });
  expect(container).toHaveTextContent("20°C");
  expect(container).not.toHaveTextContent("feelsLike");
  expect(container).not.toHaveTextContent("windSpeed");
  expect(container).not.toHaveTextContent("pressure");
  expect(container).toHaveTextContent("humidity: 60%");
  expect(container).not.toHaveTextContent(", humidity");
  expect(container).toHaveTextContent("cloudCover: 40%");
  expect(container).not.toHaveTextContent(", cloudCover");
});

it("omits absent cloud cover while preserving reported pressure", () => {
  const { container } = renderWith({ ...BASE, pressure: 1012 });
  expect(container).toHaveTextContent("pressure: 1012 hPa");
  expect(container).not.toHaveTextContent("cloudCover");
});

it("links the measured weather and only credits a rendered location, independently of radar", () => {
  const source = nth(manifest.dataSources, 0);
  const { container } = renderWith(BASE);
  act(() =>
    useWeatherStore.setState({
      currentWeatherContributors: [
        {
          sourceId: source.sourceId,
          name: source.name,
          url: source.url,
          licensing: source.licensing,
        },
      ] as NonNullable<ContributingRecord["contributors"]>,
      locationNameContributors: [
        { sourceId: "geo", name: "Location provider", url: "https://geo.test" },
      ],
      locationName: "Town",
    }),
  );
  expect(screen.getByRole("link", { name: "Weather data by Open-Meteo.com" })).toHaveAttribute(
    "href",
    "https://open-meteo.com/",
  );
  expect(container).toHaveTextContent("Location provider");
  act(() => useWeatherStore.setState({ locationName: "" }));
  expect(container).not.toHaveTextContent("Location provider");
  expect(container).not.toHaveTextContent("RainViewer");
  act(() => useWeatherStore.setState({ currentWeather: null }));
  expect(container).not.toHaveTextContent("Open-Meteo");
});

it("says how far a radar frame is from now", () => {
  const now = Math.floor(Date.now() / 1000);
  const frame = (minutes: number) => ({ time: now + minutes * 60, path: "" });
  useWeatherStore.setState({
    activeSubLayer: "radar",
    radarPastFrames: [frame(-20), frame(0)],
    radarNowcastFrames: [frame(120)],
    radarFrameIndex: 0,
  });
  const { container } = renderWith(BASE);
  expect(container).toHaveTextContent("-20m");
  act(() => useWeatherStore.setState({ radarFrameIndex: 1 }));
  expect(container).toHaveTextContent("now");
  act(() => useWeatherStore.setState({ radarFrameIndex: 2 }));
  expect(container).toHaveTextContent("+2h");
});

it("explains the colours of the layer that is on", () => {
  useWeatherStore.setState({
    activeSubLayer: "radar",
    owmAvailable: true,
    radarPastFrames: [{ time: 1, path: "/1" }],
    radarFrameIndex: 0,
  });
  const { container } = renderWith(BASE);
  const labels = () => screen.getAllByRole("listitem").map((item) => item.textContent);
  expect(labels()).toEqual(["light", "heavy", "light", "heavy"]);
  expect(container).toHaveTextContent("rain");
  expect(container).toHaveTextContent("snow");
  act(() => useWeatherStore.setState({ activeSubLayer: "wind" }));
  expect(labels()).toEqual(["18 km/h", "54 km/h", "90 km/h", "180 km/h"]);
  act(() => useWeatherStore.setState({ activeSubLayer: "clouds" }));
  expect(screen.queryByRole("list")).toBeNull();
});
