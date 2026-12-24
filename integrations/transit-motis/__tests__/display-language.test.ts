import { createMotisInstance, type MotisInstance } from "@openmapx/mobility-core/motis-client";
import { expect, it, vi } from "vitest";
import {
  getArrivals,
  getDepartures,
  getRoutesInBbox,
  getStopById,
  getStops,
  getTrip,
  planTrip,
  refreshTrip,
  searchByName,
} from "../adapter";

/** The `language` of the one request a lookup sends; its answer does not matter here. */
async function requestedLanguage(lookup: (instance: MotisInstance) => Promise<unknown>) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}));
  const instance = createMotisInstance({
    baseUrl: "http://motis.test",
    prefix: "ms:",
    provider: "ms",
  });
  instance.client.setConfig({ fetch });
  await lookup(instance).catch(() => null);
  expect(fetch).toHaveBeenCalledTimes(1);
  const input = fetch.mock.calls[0]?.[0];
  const url = new URL(input instanceof Request ? input.url : String(input));
  return url.searchParams.get("language");
}

it.each<[string, (instance: MotisInstance) => Promise<unknown>]>([
  ["departures", (motis) => getDepartures(motis, "ms:a", 60)],
  ["arrivals", (motis) => getArrivals(motis, "ms:a", 60)],
  ["journeys", (motis) => planTrip(motis, 35.7, 139.7, 35.6, 139.7, "2026-12-24", "08:00:00")],
  ["refreshed journeys", (motis) => refreshTrip(motis, "itinerary")],
  ["trips", (motis) => getTrip(motis, "ms:trip")],
  ["lines", (motis) => getRoutesInBbox(motis, [139, 35, 140, 36], "e")],
])("asks for English names of %s", async (_name, lookup) => {
  expect(await requestedLanguage(lookup)).toBe("en");
});

it.each<[string, (instance: MotisInstance) => Promise<unknown>]>([
  ["area", (motis) => getStops(motis, [139, 35, 140, 36])],
  ["name", (motis) => searchByName(motis, "京都")],
  ["id", (motis) => getStopById(motis, "ms:a")],
])("looks stops up by %s under their local names", async (_name, lookup) => {
  expect(await requestedLanguage(lookup)).toBeNull();
});
