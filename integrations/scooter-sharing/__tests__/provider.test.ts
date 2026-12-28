import {
  createSharedMobilityProviderFixtures,
  createSharedMobilityTestRuntime,
  fetchMotisRentals,
  createSharedMobilityBbox as makeBbox,
  sharedMobilityProviderContract,
} from "@openmapx/integration-framework/test/shared-mobility-provider";
import { nth } from "@openmapx/integration-framework/testing";
import type { SharedMobilityStation } from "@openmapx/mobility-core/shared-mobility";
import { describe, expect, it, vi } from "vitest";

const mobidromMocks = vi.hoisted(() => ({ searchDeNwMobidromScooter: vi.fn() }));

vi.mock("../providers/de-nw-mobidrom-scooter-client.js", () => ({
  createDeNwMobidromScooterClient: () => mobidromMocks.searchDeNwMobidromScooter,
}));

import {
  mapStationToResult,
  mapVehicleToResult,
} from "@openmapx/integration-framework/test/shared-mobility-provider";
import { dedupStations } from "@openmapx/mobility-core/dedup";
import {
  fetchGbfsData,
  fetchSwissSharedMobilityDataForBbox,
} from "@openmapx/mobility-core/gbfs-provider-base";
import { createScooterSharingProvider } from "../providers/provider.js";

const { searchDeNwMobidromScooter } = mobidromMocks;
const scooterSharingProvider = createScooterSharingProvider({
  runtime: createSharedMobilityTestRuntime(),
  dataSources: [],
  searchDeNwMobidromScooter,
});

const fixtures = createSharedMobilityProviderFixtures("scooter-sharing", "scooter_standing");
const { makeResult, makeStation, makeVehicle } = fixtures;

describe("scooterSharingProvider.search", () => {
  it("GBFS + NRW + MOTIS stations deduplicated together", async () => {
    vi.mocked(mapStationToResult).mockImplementation((s) => makeResult(s.id));
    const gbfsStation = makeStation("gbfs1", "gbfs");
    const nrwStation = makeStation("nrw1", "de-nw-mobidrom-scooter");
    const motisStation = makeStation("mo1", "motis");

    vi.mocked(fetchGbfsData).mockResolvedValue({ stations: [gbfsStation], vehicles: [] });
    vi.mocked(searchDeNwMobidromScooter).mockResolvedValue({
      stations: [nrwStation],
      vehicles: [],
    });
    vi.mocked(fetchMotisRentals).mockResolvedValue({ stations: [motisStation], vehicles: [] });

    await scooterSharingProvider.search(makeBbox());

    const dedupCall = nth(vi.mocked(dedupStations).mock.calls, 0)[0] as SharedMobilityStation[];
    expect(fetchSwissSharedMobilityDataForBbox).toHaveBeenCalledOnce();
    expect(dedupCall).toHaveLength(3);
    expect(dedupCall.map((station) => station.id)).toEqual(["mo1", "gbfs1", "nrw1"]);
  });

  it("vehicles from GBFS, NRW and MOTIS are collected", async () => {
    vi.mocked(mapStationToResult).mockImplementation((s) => makeResult(s.id));
    vi.mocked(mapVehicleToResult).mockImplementation((v) => makeResult(v.id));
    const gbfsVehicle = makeVehicle("gbfs-v1", "gbfs");
    const nrwVehicle = makeVehicle("nrw-v1", "de-nw-mobidrom-scooter");
    const motisVehicle = makeVehicle("mo-v1", "motis");

    vi.mocked(fetchGbfsData).mockResolvedValue({ stations: [], vehicles: [gbfsVehicle] });
    vi.mocked(searchDeNwMobidromScooter).mockResolvedValue({
      stations: [],
      vehicles: [nrwVehicle],
    });
    vi.mocked(fetchMotisRentals).mockResolvedValue({ stations: [], vehicles: [motisVehicle] });
    vi.mocked(dedupStations).mockReturnValue([]);

    const results = (await scooterSharingProvider.search(makeBbox())).data;

    expect(mapVehicleToResult).toHaveBeenCalledTimes(3);
    expect(mapVehicleToResult).toHaveBeenCalledWith(expect.objectContaining(gbfsVehicle));
    expect(mapVehicleToResult).toHaveBeenCalledWith(expect.objectContaining(nrwVehicle));
    expect(mapVehicleToResult).toHaveBeenCalledWith(expect.objectContaining(motisVehicle));
    expect(results).toHaveLength(3);
  });

  it("stations + vehicles combined in results", async () => {
    vi.mocked(mapStationToResult).mockImplementation((s) => makeResult(s.id));
    vi.mocked(mapVehicleToResult).mockImplementation((v) => makeResult(v.id));
    const gbfsStation = makeStation("gbfs-s1", "gbfs");
    const nrwVehicle = makeVehicle("nrw-v1", "de-nw-mobidrom-scooter");

    vi.mocked(fetchGbfsData).mockResolvedValue({ stations: [gbfsStation], vehicles: [] });
    vi.mocked(searchDeNwMobidromScooter).mockResolvedValue({
      stations: [],
      vehicles: [nrwVehicle],
    });
    vi.mocked(fetchMotisRentals).mockResolvedValue({ stations: [], vehicles: [] });
    vi.mocked(dedupStations).mockReturnValue([gbfsStation]);

    const results = (await scooterSharingProvider.search(makeBbox())).data;

    expect(results).toHaveLength(2);
  });

  it("individual source failures handled gracefully", async () => {
    vi.mocked(mapVehicleToResult).mockImplementation((v) => makeResult(v.id));
    vi.mocked(fetchGbfsData).mockRejectedValue(new Error("down"));
    vi.mocked(searchDeNwMobidromScooter).mockResolvedValue({
      stations: [],
      vehicles: [makeVehicle("nrw-v1", "de-nw-mobidrom-scooter")],
    });
    vi.mocked(fetchMotisRentals).mockRejectedValue(new Error("down"));
    vi.mocked(dedupStations).mockReturnValue([]);

    const results = (await scooterSharingProvider.search(makeBbox())).data;

    expect(results).toHaveLength(1);
    expect(results[0]?.id).toBe("nrw-v1");
  });

  it("all sources fail → returns empty array", async () => {
    vi.mocked(fetchGbfsData).mockRejectedValue(new Error("down"));
    vi.mocked(searchDeNwMobidromScooter).mockRejectedValue(new Error("down"));
    vi.mocked(fetchMotisRentals).mockRejectedValue(new Error("down"));
    vi.mocked(dedupStations).mockReturnValue([]);

    const results = (await scooterSharingProvider.search(makeBbox())).data;
    expect(results).toEqual([]);
  });

  it("fetches GBFS with scooter form factors and 'other' exclude", async () => {
    vi.mocked(fetchGbfsData).mockResolvedValue({ stations: [], vehicles: [] });
    vi.mocked(searchDeNwMobidromScooter).mockResolvedValue({ stations: [], vehicles: [] });
    vi.mocked(fetchMotisRentals).mockResolvedValue({ stations: [], vehicles: [] });
    vi.mocked(dedupStations).mockReturnValue([]);

    await scooterSharingProvider.search(makeBbox());

    expect(fetchGbfsData).toHaveBeenCalledWith(
      makeBbox(),
      expect.any(Set),
      expect.any(Object),
      "other",
    );
    const formFactors = nth(vi.mocked(fetchGbfsData).mock.calls, 0)[1] as Set<string>;
    expect(formFactors.has("scooter_standing")).toBe(true);
    expect(formFactors.has("scooter_seated")).toBe(true);
    expect(formFactors.has("moped")).toBe(true);
  });

  it("MOTIS called with scooter form factors", async () => {
    vi.mocked(fetchGbfsData).mockResolvedValue({ stations: [], vehicles: [] });
    vi.mocked(searchDeNwMobidromScooter).mockResolvedValue({ stations: [], vehicles: [] });
    vi.mocked(fetchMotisRentals).mockResolvedValue({ stations: [], vehicles: [] });
    vi.mocked(dedupStations).mockReturnValue([]);

    await scooterSharingProvider.search(makeBbox());

    const bbox = makeBbox();
    expect(fetchMotisRentals).toHaveBeenCalledWith(
      [bbox.west, bbox.south, bbox.east, bbox.north],
      ["scooter_standing", "scooter_seated", "moped"],
      expect.any(Function),
    );
  });

  it("NRW Mobidrom called with same bbox", async () => {
    vi.mocked(fetchGbfsData).mockResolvedValue({ stations: [], vehicles: [] });
    vi.mocked(searchDeNwMobidromScooter).mockResolvedValue({ stations: [], vehicles: [] });
    vi.mocked(fetchMotisRentals).mockResolvedValue({ stations: [], vehicles: [] });
    vi.mocked(dedupStations).mockReturnValue([]);

    const bbox = makeBbox();
    await scooterSharingProvider.search(bbox);

    expect(searchDeNwMobidromScooter).toHaveBeenCalledWith(bbox);
  });
});

sharedMobilityProviderContract({
  name: "scooter sharing",
  provider: scooterSharingProvider,
  formFactors: ["scooter_standing", "scooter_seated", "moped"],
  mapContextOptions: { systemIds: ["voioslo"], vehicleTypeIds: ["scooter"] },
});
