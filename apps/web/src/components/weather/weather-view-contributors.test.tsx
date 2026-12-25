import { createTheme, ThemeProvider } from "@mui/material/styles";
import { buildAttributionPresentation } from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { parseLicensing } from "@openmapx/mobility-core/licensing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { act, createFakeMap, type FakeMap, fireEvent, nth, render, screen } from "@/test";
import brightSkyManifest from "../../../../../integrations/weather-bright-sky/manifest.json";
import metNorwayManifest from "../../../../../integrations/weather-met-norway/manifest.json";
import openWeatherManifest from "../../../../../integrations/weather-openweathermap/manifest.json";

let mobile = false;
let unavailable = false;
vi.mock("@mui/material/useMediaQuery", () => ({ default: () => mobile }));

let fake: FakeMap;
const MAP_REF = {
  get current() {
    return fake.map;
  },
};
let response: {
  current: {
    weatherCode: number;
    isDay: boolean;
    temperature: number;
    windSpeed: number;
    humidity: number;
    pressure: number;
    windDirection: number;
    feelsLike: number;
  };
  source: string;
  contributors: Attribution[];
} = {
  current: {
    weatherCode: 0,
    isDay: true,
    temperature: 20,
    windSpeed: 5,
    humidity: 60,
    pressure: 1000,
    windDirection: 0,
    feelsLike: 20,
  },
  source: "unknown",
  contributors: [
    {
      sourceId: "actual",
      name: "Captured actual supplier",
      url: "https://actual.test",
      attributionText: '<a href="https://actual.test/">Captured required notice</a>',
    },
  ],
};
const failed = {
  data: undefined,
  isError: true,
  isPending: false,
  fetchStatus: "idle",
  refetch: vi.fn(),
};
let forecast: object = failed;
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => Object.assign((key: string) => key, { has: () => true }),
}));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useCurrentWeather: () => (unavailable ? failed : { data: response, isLoading: false }),
  useWeatherForecast: () => forecast,
}));
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef: MAP_REF, mapReady: true }),
}));
vi.mock("@/integration-api/components/WeatherIcon", () => ({ WeatherIcon: () => null }));

import { PlaceWeather } from "@/components/panels/place/PlaceWeather";
import { WeatherWidget } from "./WeatherWidget";

afterEach(() => {
  vi.useRealTimers();
});
beforeEach(() => {
  mobile = false;
  unavailable = false;
  forecast = failed;
  fake = createFakeMap();
  useMapAttributionStore.setState({ byLayer: {} });
  response = {
    ...response,
    contributors: [
      {
        sourceId: "actual",
        name: "Captured actual supplier",
        url: "https://actual.test",
        attributionText: '<a href="https://actual.test/">Captured required notice</a>',
      },
    ],
  };
});
it("widget tooltip shows the complete decoded notice with quoted greater-than attributes", () => {
  nth(response.contributors, 0).attributionText =
    '<a title="A > B" href="https://actual.test">A &amp; B &copy; data</a> (CC BY 4.0)';
  render(<WeatherWidget />);
  expect(screen.getByTitle("A & B © data (CC BY 4.0)")).toBeVisible();
});
it("place weather credits captured receipts even when the live registry cannot identify the legacy source", () => {
  render(<PlaceWeather lat={51} lng={6} />);
  expect(screen.getByRole("link", { name: "Captured required notice" })).toBeVisible();
});
it("place weather credits the forecast's supplier too", () => {
  forecast = {
    data: {
      hourly: {
        source: "ahead",
        points: [{ time: "2099-01-01T00:00:00Z", temperature: 5, weatherCode: 0 }],
        contributors: [{ sourceId: "ahead", name: "Forecast supplier", url: "https://a.test" }],
      },
      daily: { source: null, points: [], contributors: [] },
    },
  };
  render(<PlaceWeather lat={51} lng={6} />);
  expect(screen.getByRole("link", { name: "Captured required notice" })).toBeVisible();
  expect(screen.getByRole("link", { name: "Forecast supplier" })).toBeVisible();
});
it("place weather says what is missing once and retries all of it", () => {
  const { rerender } = render(<PlaceWeather lat={51} lng={6} />);
  expect(screen.getByRole("alert")).toHaveTextContent("forecastUnavailable");
  unavailable = true;
  rerender(<PlaceWeather lat={51} lng={6} />);
  expect(screen.getByRole("alert")).toHaveTextContent("noData");
  failed.refetch.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "retry" }));
  expect(failed.refetch).toHaveBeenCalledTimes(2);
});
it("place weather keeps the forecast when only the current weather fails", () => {
  unavailable = true;
  forecast = {
    data: {
      hourly: { source: null, points: [] },
      daily: {
        source: "ahead",
        points: [{ date: "2099-01-01", temperatureMax: 5, temperatureMin: 1, weatherCode: 0 }],
      },
    },
  };
  render(<PlaceWeather lat={51} lng={6} />);
  expect(screen.getByRole("alert")).toHaveTextContent("currentUnavailable");
  expect(screen.getByRole("list", { name: "nextDays" })).toBeVisible();
});
it("keeps the weather credit below the displayed reading until its replacement arrives, with no map registration", () => {
  vi.useFakeTimers();
  fake.state.zoom = 7;
  const { rerender } = render(<WeatherWidget />);
  const move = (zoom: number) =>
    act(() => {
      fake.state.zoom = zoom;
      fake.emit("moveend");
      vi.advanceTimersByTime(2000);
    });
  const credit = () => screen.queryByRole("link", { name: "Captured required notice" });
  expect(credit()).toBeNull();
  move(8);
  expect(credit()).toBeVisible();
  expect(
    screen
      .getByText("20°C")
      .compareDocumentPosition(screen.getByRole("link", { name: "Captured required notice" })),
  ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(useMapAttributionStore.getState().byLayer).toEqual({});
  move(7);
  expect(credit()).toBeNull();
  move(8);
  expect(credit()).toBeVisible();
  mobile = true;
  rerender(<WeatherWidget />);
  expect(credit()).toBeNull();
  unavailable = true;
  mobile = false;
  rerender(<WeatherWidget />);
  expect(screen.queryByText("20°C")).toBeNull();
  expect(credit()).toBeNull();
  unavailable = false;
  response = { ...response, contributors: [] };
  rerender(<WeatherWidget />);
  expect(screen.getByText("20°C")).toBeVisible();
  expect(screen.queryByRole("button", { name: "attributions" })).toBeNull();
  expect(credit()).toBeNull();
  expect(useMapAttributionStore.getState().byLayer).toEqual({});
});

function setSource(
  source: { sourceId: string; name: string; url: string; attribution?: string; licensing: unknown },
  modified = false,
) {
  const contributor: Attribution = {
    sourceId: source.sourceId,
    name: source.name,
    url: source.url,
    attributionText: source.attribution,
    licensing: parseLicensing(source.licensing),
    ...(modified ? { modified: true } : {}),
  };
  response = { ...response, source: source.sourceId, contributors: [contributor] };
}

it("links both DWD and Bright Sky beside the reading and keeps full terms in details", () => {
  setSource(nth(brightSkyManifest.dataSources, 0), true);
  const { container } = render(<WeatherWidget />);
  expect(container).toHaveTextContent("Quelle: Deutscher Wetterdienst via Bright Sky");
  expect(container).toHaveTextContent("data modified");
  expect(screen.getByRole("link", { name: "Deutscher Wetterdienst" })).toHaveAttribute(
    "href",
    "https://www.dwd.de/",
  );
  expect(screen.getByRole("link", { name: "Bright Sky" })).toHaveAttribute(
    "href",
    "https://brightsky.dev/",
  );
  const credits = screen.getByRole("button", { name: "attributions" });
  expect(credits).toHaveTextContent(/^$/);
  expect(credits).toHaveAttribute("title", "attributions");
  fireEvent.click(credits);
  expect(screen.getByRole("dialog")).toHaveTextContent("CC-BY-4.0");
  const presentation = buildAttributionPresentation(nth(response.contributors, 0), "content");
  expect(presentation.fullHtml).toContain("Bright Sky access/passed-through DWD policy terms");
  expect(presentation.detail?.licensing).toEqual(nth(brightSkyManifest.dataSources, 0).licensing);
});

it.each(["light", "dark"] as const)(
  "keeps the %s OpenWeather brand with wording and ODbL beside the values",
  (mode) => {
    setSource(nth(openWeatherManifest.dataSources, 0));
    const { container } = render(
      <ThemeProvider theme={createTheme({ palette: { mode } })}>
        <WeatherWidget />
      </ThemeProvider>,
    );
    expect(container).toHaveTextContent("Weather data provided by OpenWeather");
    expect(screen.getByRole("img", { name: "OpenWeather" })).toHaveAttribute(
      "src",
      mode === "dark" ? "/attribution/openweather-white.png" : "/attribution/openweather.png",
    );
    expect(screen.getByRole("link", { name: "ODbL-1.0" })).toHaveAttribute(
      "href",
      "https://opendatacommons.org/licenses/odbl/1-0/",
    );
  },
);

it("retains the complete MET Norway grants in the associated details", () => {
  setSource(nth(metNorwayManifest.dataSources, 0), true);
  render(<WeatherWidget />);
  expect(screen.queryByRole("group", { name: "attributions" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "attributions" }));
  const dialog = screen.getByRole("dialog");
  for (const label of ["MET Norway", "CC-BY-4.0", "NLOD-2.0"])
    expect(dialog).toHaveTextContent(label);
  expect(buildAttributionPresentation(nth(response.contributors, 0), "content").fullHtml).toContain(
    "data modified",
  );
  expect(dialog.querySelector('a[href="https://api.met.no/doc/TermsOfService"]')).not.toBeNull();
});

it("uses the captured provider name when no explicit credit is supplied", () => {
  response = {
    ...response,
    contributors: [{ sourceId: "actual", name: "Captured actual supplier" }],
  };
  render(<WeatherWidget />);
  expect(screen.getByTitle("Captured actual supplier")).toBeVisible();
  expect(screen.getByText("Captured actual supplier")).toBeVisible();
});
