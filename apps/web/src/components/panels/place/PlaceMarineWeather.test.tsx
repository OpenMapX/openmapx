import { apiClient, type MarineWeatherResponse, useMarineWeather } from "@openmapx/core";
import {
  dataSourceToAttribution,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { afterEach, expect, it, vi } from "vitest";
import { nth, render, renderHookWithQuery, screen, waitFor } from "@/test";
import manifest from "../../../../../../integrations/knowledge-marine-weather/manifest.json";
import { PlaceMarineWeatherContent } from "./PlaceMarineWeather";

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
afterEach(() => vi.restoreAllMocks());

const time = "2026-06-14T00:00:00.000Z";
const legacy = {
  location: { lat: 48, lng: -4 },
  source: "open-meteo-marine" as const,
  current: { time, waveHeightM: 1, seaState: "slight" as const },
  hourly: [{ time, waveHeightM: 1 }],
};
function reading(showCurrent = false) {
  const sources = manifest.dataSources.map(dataSourceToAttribution);
  const primary = [nth(sources, 0), nth(sources, 1)];
  const secondary = [nth(sources, 0), nth(sources, 2)];
  const fieldContributors = {
    "current.wave": primary,
    "current.seaState": primary.map((source) => ({ ...source, modified: true as const })),
    "hourly.wave": primary,
    "hourly.seaLevel": secondary,
    ...(showCurrent ? { "current.current": secondary, "hourly.current": secondary } : {}),
  };
  return {
    ...legacy,
    marineRevision: "mfwam-smoc-ms-v1" as const,
    current: { ...legacy.current, ...(showCurrent ? { currentVelocityMs: 0.3 } : {}) },
    hourly: [
      {
        time,
        waveHeightM: 1,
        seaLevelHeightM: 0.1,
        ...(showCurrent ? { currentVelocityMs: 0.3 } : {}),
      },
    ],
    contributors: snapshotContributors(...Object.values(fieldContributors)),
    fieldContributors,
  };
}

it("never labels an unversioned existing response with the proposed models", () => {
  const { container } = render(
    <PlaceMarineWeatherContent data={legacy as MarineWeatherResponse} />,
  );
  expect(container).toBeEmptyDOMElement();
});

it("credits the displayed waves and their derived sea state, adding SMOC only for visible current", () => {
  const { container, rerender } = render(<PlaceMarineWeatherContent data={reading()} />);
  expect(container).toHaveTextContent("derivedSeaState");
  expect(container).toHaveTextContent("Météo-France MFWAM");
  expect(container).toHaveTextContent("Generated using E.U. Copernicus Marine Service Information");
  expect(container).toHaveTextContent("data modified");
  expect(container).not.toHaveTextContent("SMOC");
  expect(container.querySelector('a[href="https://open-meteo.com/"]')).not.toBeNull();
  expect(container.querySelector('a[href="https://doi.org/10.48670/moi-00017"]')).not.toBeNull();
  rerender(<PlaceMarineWeatherContent data={reading(true)} />);
  expect(screen.getByText("velocityMs")).toBeVisible();
  expect(container).toHaveTextContent("Météo-France SMOC");
  expect(container.querySelector('a[href="https://doi.org/10.48670/moi-00016"]')).not.toBeNull();
});

it.each([
  "legacy",
  "unknown",
  "missing map",
  "wrong product",
  "serialized map",
  "extra field source",
  "nonfinite",
  "empty union",
  "current missing wave",
  "mismatched value",
] as const)("rejects an unverifiable %s payload before query publication", async (mode) => {
  let body: unknown = legacy;
  if (mode !== "legacy") {
    const data = reading(true);
    if (mode === "unknown") Object.assign(data, { marineRevision: "unknown" });
    if (mode === "missing map") Reflect.deleteProperty(data, "fieldContributors");
    if (mode === "serialized map")
      Object.assign(data, { fieldContributors: JSON.stringify(data.fieldContributors) });
    if (mode === "extra field source")
      data.fieldContributors["current.wave"].push(nth(data.fieldContributors["current.wave"], 0));
    if (mode === "wrong product")
      data.fieldContributors["current.wave"] = data.fieldContributors["hourly.seaLevel"];
    if (mode === "nonfinite") data.current.waveHeightM = Number.NaN;
    if (mode === "empty union") data.contributors = [];
    if (mode === "current missing wave") Reflect.deleteProperty(data.current, "waveHeightM");
    if (mode === "mismatched value") data.current.waveHeightM = 3;
    body = data;
  }
  vi.spyOn(apiClient, "getOptional").mockResolvedValue(body);
  const { result, queryClient } = renderHookWithQuery(() => useMarineWeather(48, -4));
  await waitFor(() => expect(result.current.isFetched).toBe(true));
  expect(result.current.data).toBeFalsy();
  expect(queryClient.getQueryData(["marine-weather", "mfwam-smoc-ms-v1", 48, -4])).toBeUndefined();
});

it("uses the same model revision in the HTTP request and the query cache", async () => {
  const data = reading(true);
  const get = vi
    .spyOn(apiClient, "getOptional")
    .mockResolvedValue(JSON.parse(JSON.stringify(data)));
  const { result, queryClient } = renderHookWithQuery(() => useMarineWeather(48, -4));
  await waitFor(() => expect(result.current.data).toEqual(data));
  expect(get).toHaveBeenCalledWith(
    "/api/integrations/knowledge-marine-weather/marine",
    { lat: "48", lng: "-4", marineRevision: "mfwam-smoc-ms-v1" },
    expect.objectContaining({ signal: expect.anything() }),
  );
  expect(queryClient.getQueryData(["marine-weather", "mfwam-smoc-ms-v1", 48, -4])).toEqual(data);
});
