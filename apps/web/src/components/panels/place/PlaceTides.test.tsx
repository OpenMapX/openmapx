import { type TidesResponse, useSettingsStore } from "@openmapx/core";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations:
    () =>
    (key: string, values?: Record<string, unknown>): string =>
      values ? `${key}:${Object.values(values).join(",")}` : key,
}));

import { PlaceTidesContent } from "./PlaceTides";

const SAN_FRANCISCO = { lat: 37.7749, lng: -122.4194 };

const baseResponse: TidesResponse = {
  station: {
    id: "station-1",
    name: "Test Station",
    lat: 54.1,
    lng: 10.8,
    distanceKm: 1.2,
  },
  events: [],
  curve: [],
  datum: "MLLW",
  units: "english",
  heightSource: "prediction",
  provider: {
    integrationId: "knowledge-tides-ioc",
    sourceId: "ioc-sealevel-monitoring",
  },
};

describe("PlaceTidesContent", () => {
  beforeEach(() => {
    vi.setSystemTime(new Date("2026-05-18T00:00:00Z"));
    useSettingsStore.setState({ units: "metric", timeFormat: "24h" });
  });
  afterEach(() => {
    useSettingsStore.setState(useSettingsStore.getInitialState());
    vi.useRealTimers();
  });

  // Noon in San Francisco is evening or the next day for most readers.
  it("sorts the tides into the place's days and writes them in its time", () => {
    vi.setSystemTime(new Date("2026-05-18T19:00:00Z"));
    render(
      <PlaceTidesContent
        {...SAN_FRANCISCO}
        data={{
          ...baseResponse,
          events: [
            { time: "2026-05-18T06:30Z", type: "H", valueFt: 5 }, // 23:30 on the 17th
            { time: "2026-05-18T07:30Z", type: "L", valueFt: 1 }, // 00:30 on the 18th
            { time: "2026-05-19T06:30Z", type: "H", valueFt: 5 }, // 23:30 on the 18th
            { time: "2026-05-19T07:30Z", type: "L", valueFt: 1 }, // 00:30 on the 19th
          ],
        }}
      />,
    );

    const page = document.body.textContent ?? "";
    expect(page).toContain("nextHigh23:30");
    expect(page).toContain("nextLow00:30");
    expect(page).toMatch(/todayTitlelow00:30.*high23:30.*tomorrowTitlelow00:30/);
    expect(screen.getAllByText("23:30")).toHaveLength(2);
  });

  const readings: TidesResponse = {
    ...baseResponse,
    currentLevel: { time: "2026-05-18T00:00:00Z", valueFt: -0.01 },
    events: [{ time: "2026-05-18T02:00:00Z", type: "H", valueFt: 4.66 }],
    met: { time: "2026-05-18T00:00:00Z", waterTempF: 59, airTempF: 68, pressureMb: 1013.2 },
  };

  it("writes heights, temperatures and distances in metric units", () => {
    render(<PlaceTidesContent {...SAN_FRANCISCO} data={readings} />);

    expect(screen.getAllByText("1.42 m")).not.toHaveLength(0);
    expect(screen.getByText("0.00 m")).toBeInTheDocument();
    expect(screen.getByText(/waterTemp:15°C.+airTemp:20°C.+1013 hPa/)).toBeInTheDocument();
    expect(screen.getByText("stationLabel:Test Station,1.2 km")).toBeInTheDocument();
  });

  it("writes them in imperial units for readers who chose those", () => {
    useSettingsStore.setState({ units: "imperial" });
    render(<PlaceTidesContent {...SAN_FRANCISCO} data={readings} />);

    expect(screen.getAllByText("4.7 ft")).not.toHaveLength(0);
    expect(screen.getByText("0.0 ft")).toBeInTheDocument();
    expect(screen.getByText(/waterTemp:59°F.+airTemp:68°F.+1013 hPa/)).toBeInTheDocument();
    expect(screen.getByText("stationLabel:Test Station,3937 ft")).toBeInTheDocument();
  });

  it("draws the last 24 hours of a gauge, and a prediction around the present", () => {
    const curve = Array.from({ length: 49 }, (_, i) => ({
      time: new Date(Date.parse("2026-05-17T00:00:00Z") + i * 1_800_000).toISOString(),
      valueFt: Math.sin(i / 4),
    }));
    const starts = (["observation", "prediction"] as const).map((heightSource) => {
      const { container, unmount } = render(
        <PlaceTidesContent {...SAN_FRANCISCO} data={{ ...baseResponse, curve, heightSource }} />,
      );
      const path = container.querySelector('path[fill="none"]')?.getAttribute("d") ?? "";
      unmount();
      return { points: path.split("L").length, firstX: Number.parseFloat(path.slice(1)) };
    });

    expect(starts).toEqual([
      { points: 49, firstX: 6 },
      { points: 25, firstX: 6 },
    ]);
  });

  it("renders upcoming predictions when no current observation is available", () => {
    render(
      <PlaceTidesContent
        {...SAN_FRANCISCO}
        data={{
          ...baseResponse,
          events: [
            { time: "2026-05-18T02:00:00Z", type: "H", valueFt: 3.4 },
            { time: "2026-05-18T08:00:00Z", type: "L", valueFt: 0.6 },
          ],
        }}
      />,
    );

    expect(screen.getByText("nextHigh")).toBeInTheDocument();
    expect(screen.getByText("nextLow")).toBeInTheDocument();
    expect(screen.queryByText("currentLevel")).not.toBeInTheDocument();
  });

  it.each([
    ["MLLW", "datumNoteMllw"],
    ["chart_datum", "datumNoteChartDatum"],
    ["gauge_zero", "datumNoteGaugeZero"],
    ["sensor_reference", "datumNoteSensorReference"],
  ] as const)("names the %s reference the heights are measured from", (datum, note) => {
    render(<PlaceTidesContent {...SAN_FRANCISCO} data={{ ...baseResponse, datum }} />);

    expect(screen.getByText(note)).toBeInTheDocument();
    expect(screen.queryAllByText(/^datumNote/)).toHaveLength(1);
  });

  it("says predicted heights exclude wind and storm surge, beside a measured level", () => {
    render(
      <PlaceTidesContent
        {...SAN_FRANCISCO}
        data={{
          ...baseResponse,
          heightSource: "prediction",
          events: [{ time: "2026-05-18T02:00:00Z", type: "H", valueFt: 3.4 }],
          currentLevel: { time: "2026-05-18T00:00:00Z", valueFt: 2.1 },
        }}
      />,
    );

    expect(screen.getByText("predictionDisclaimer")).toBeInTheDocument();
  });

  it("makes no astronomical-tide claim about measured water levels", () => {
    render(
      <PlaceTidesContent
        {...SAN_FRANCISCO}
        data={{
          ...baseResponse,
          heightSource: "observation",
          datum: "gauge_zero",
          events: [{ time: "2026-05-17T20:00:00Z", type: "H", valueFt: 3.4 }],
          curve: [
            { time: "2026-05-17T20:00:00Z", valueFt: 3.4 },
            { time: "2026-05-17T23:00:00Z", valueFt: 2.1 },
          ],
          currentLevel: { time: "2026-05-17T23:00:00Z", valueFt: 2.1 },
        }}
      />,
    );

    expect(screen.getByText("currentLevel")).toBeInTheDocument();
    expect(screen.queryByText(/Disclaimer$/)).not.toBeInTheDocument();
  });

  it("renders a current observation when no predictions are available", () => {
    render(
      <PlaceTidesContent
        {...SAN_FRANCISCO}
        data={{
          ...baseResponse,
          currentLevel: {
            time: "2026-05-18T00:00:00Z",
            valueFt: 2.1,
            quality: "v",
          },
        }}
      />,
    );

    expect(screen.getByText("currentLevel")).toBeInTheDocument();
    expect(screen.getByText("0.64 m")).toBeInTheDocument();
    expect(screen.queryByText("nextHigh")).not.toBeInTheDocument();
    expect(screen.queryByText("nextLow")).not.toBeInTheDocument();
  });

  it("projects the old prediction and fresh current-level receipts while excluding hidden tide fields", () => {
    render(
      <PlaceTidesContent
        {...SAN_FRANCISCO}
        data={{
          ...baseResponse,
          currentLevel: { time: "2026-05-18T00:00:00Z", valueFt: 2.1 },
          events: [{ time: "2026-05-18T02:00:00Z", type: "H", valueFt: 3.4 }],
          contributors: [{ sourceId: "blended", name: "Unselected blended credit" }],
          fieldContributors: {
            station: [],
            events: [{ sourceId: "same", name: "Prediction terms A" }],
            currentLevel: [{ sourceId: "same", name: "Observation terms B" }],
            curve: [{ sourceId: "hidden", name: "Hidden curve credit" }],
            met: [{ sourceId: "hidden", name: "Hidden met credit" }],
          },
        }}
      />,
    );
    expect(screen.getByText(/Prediction terms A/)).toBeInTheDocument();
    expect(screen.getByText(/Observation terms B/)).toBeInTheDocument();
    expect(
      screen.queryByText(/Hidden curve credit|Hidden met credit|Unselected blended credit/),
    ).not.toBeInTheDocument();
  });
});
