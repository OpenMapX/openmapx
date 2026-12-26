import { fakeHttpClient, httpStatus } from "@openmapx/integration-framework/testing";
import { describe, expect, it } from "vitest";
import { loadPegelonlineStations } from "../catalog.js";

describe("loadPegelonlineStations", () => {
  const water = (shortname: string) => ({ shortname });
  const characteristic = (...names: string[]) => [
    { characteristicValues: names.map((shortname) => ({ shortname })) },
  ];

  it("reads gauges by the sea and collapses whitespace in their names", async () => {
    const http = fakeHttpClient(() => [
      {
        uuid: "uuid-1",
        shortname: "LIST  AUF SYLT",
        latitude: 55.02,
        longitude: 8.44,
        water: water("NORDSEE"),
      },
      { uuid: "uuid-2", shortname: "NO COORDS", water: water("NORDSEE") },
    ]);

    expect(await loadPegelonlineStations(http)).toEqual([
      { uuid: "uuid-1", name: "LIST AUF SYLT", lat: 55.02, lng: 8.44 },
    ]);
  });

  it("takes the tidal gauges of a river with a shorter reach, not those upstream", async () => {
    const elbe = { latitude: 53.55, longitude: 9.97, water: water("ELBE") };
    const http = fakeHttpClient(() => [
      {
        ...elbe,
        uuid: "hamburg",
        shortname: "HAMBURG ST. PAULI",
        timeseries: characteristic("MW", "MThw", "MTnw"),
      },
      {
        ...elbe,
        uuid: "dresden",
        shortname: "DRESDEN",
        timeseries: characteristic("MNW", "MW", "MHW"),
      },
      { ...elbe, uuid: "lauenburg", shortname: "LAUENBURG", timeseries: [{}] },
    ]);

    expect(await loadPegelonlineStations(http)).toEqual([
      { uuid: "hamburg", name: "HAMBURG ST. PAULI", lat: 53.55, lng: 9.97, reachKm: 10 },
    ]);
  });

  it("rejects a failed list", async () => {
    await expect(loadPegelonlineStations(fakeHttpClient(() => httpStatus(502)))).rejects.toThrow();
  });
});
