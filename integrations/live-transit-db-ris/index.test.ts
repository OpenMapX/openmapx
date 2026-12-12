import {
  createMockIntegrationContext,
  type FakeHttpClient,
  type FakeHttpRequest,
  fakeHttpClient,
} from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { setup } from "./index.js";

const GERMANY_CENTER = { lat: 52.52, lng: 13.405 };
const OUTSIDE = { lat: 0, lng: 0 };

function mockOk(data: unknown) {
  return data;
}

/** Run setup() with credentials and return the registered realtime provider. */
function registerProvider() {
  const ctx = createMockIntegrationContext({
    id: "live-transit-db-ris",
    config: { clientId: "cid", apiKey: "key" },
    manifest: { dataSources: [] } as never,
    http: transport,
  });
  setup(ctx);
  const provider = ctx.registered.realtime[0];
  if (!provider?.getVehiclePositions) throw new Error("no vehicle position provider registered");
  return { ...provider, getVehiclePositions: provider.getVehiclePositions.bind(provider) };
}

function liveEntry(overrides: Record<string, unknown> = {}) {
  return {
    journeyID: "j-live",
    latitude: GERMANY_CENTER.lat,
    longitude: GERMANY_CENTER.lng,
    direction: 180,
    speed: 36,
    info: {
      transportAtStart: { journeyName: "ICE 521", category: "HIGH_SPEED_TRAIN" },
      origin: { name: "Köln Hbf" },
      destination: { name: "Berlin Hbf" },
    },
    meta: { timeCreated: "2026-03-10T10:00:00Z" },
    ...overrides,
  };
}

let mockFetch: Mock<(input: FakeHttpRequest) => unknown>;
let transport: FakeHttpClient;

beforeEach(() => {
  mockFetch = vi.fn<(input: FakeHttpRequest) => unknown>();
  transport = fakeHttpClient((request) => mockFetch(request));
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** First POST is /journey-positions/ (live), second is .../emulated. */
function mockPositions(live: unknown, emulated: unknown) {
  mockFetch.mockImplementation((request: { url: string }) =>
    Promise.resolve(mockOk(request.url.includes("/emulated") ? emulated : live)),
  );
}

describe("live-transit-db-ris setup", () => {
  it("registers a realtime provider exposing vehicle positions only", () => {
    const provider = registerProvider();
    expect(provider.id).toBe("live-transit-db-ris");
    expect(provider.capabilities.vehiclePositions).toBe(true);
    expect(provider.capabilities.alerts).toMatchObject({ byBbox: false });
  });
});

describe("getVehiclePositions", () => {
  it("releases a failed pair so the next viewport can recover", async () => {
    const provider = registerProvider();
    mockFetch.mockRejectedValue(new Error("offline"));
    const failed = await provider.getVehiclePositions([13, 52, 14, 53]);
    expect(failed.data).toEqual([]);
    mockPositions({ positions: [liveEntry()] }, { positions: [] });
    const recovered = await provider.getVehiclePositions([13, 52, 14, 53]);
    expect(recovered.data).toHaveLength(1);
  });

  it("maps a live journey position into a rail LiveTransitVehicle", async () => {
    mockPositions({ positions: [liveEntry()] }, { positions: [] });

    const result = await registerProvider().getVehiclePositions([5.87, 47.27, 15.04, 55.06]);

    expect(result.data).toEqual([
      {
        contributors: [],
        id: "db-ris-maps:j-live",
        provider: "db-ris-maps",
        sourceId: "db-ris-maps",
        mode: "rail",
        displayLabel: "ICE 521",
        secondaryLabel: "Köln Hbf -> Berlin Hbf",
        positionKind: "observed",
        tripId: "ris:j-live",
        trainNumber: "521",
        lat: GERMANY_CENTER.lat,
        lng: GERMANY_CENTER.lng,
        bearing: 180,
        speed: 10,
        label: "ICE 521\nKöln Hbf -> Berlin Hbf",
        updatedAt: "2026-03-10T10:00:00Z",
      },
    ]);
  });

  it("filters out vehicles outside the requested bbox", async () => {
    mockPositions(
      {
        positions: [
          liveEntry({ journeyID: "j-far", latitude: OUTSIDE.lat, longitude: OUTSIDE.lng }),
        ],
      },
      { positions: [] },
    );

    const result = await registerProvider().getVehiclePositions([5.87, 47.27, 15.04, 55.06]);
    expect(result.data).toEqual([]);
  });

  it("prefers the live feed over the emulated feed for the same journey id", async () => {
    mockPositions(
      { positions: [liveEntry({ info: { transportAtStart: { journeyName: "LIVE" } } })] },
      { positions: [liveEntry({ info: { transportAtStart: { journeyName: "EMULATED" } } })] },
    );

    const result = await registerProvider().getVehiclePositions([5.87, 47.27, 15.04, 55.06]);
    expect(result.data).toHaveLength(1);
    expect(result.data[0]?.displayLabel).toBe("LIVE");
    expect(result.data[0]?.positionKind).toBe("observed");
  });

  it("marks an emulated position as an estimate, not an observation", async () => {
    mockPositions(
      { positions: [] },
      {
        positions: [
          liveEntry({
            journeyID: "j-emulated",
            info: { transportAtStart: { journeyNumber: 25055, category: "RB" } },
          }),
        ],
      },
    );

    const result = await registerProvider().getVehiclePositions([5.87, 47.27, 15.04, 55.06]);
    expect(result.data).toHaveLength(1);
    expect(result.data[0]).toMatchObject({
      positionKind: "interpolated",
      displayLabel: "RB 25055",
      trainNumber: "25055",
    });
  });

  it.each([
    [{ journeyNumber: 578, journeyName: "ICE 578" }, "578"],
    [{ journeyName: "IC 2013" }, "2013"],
    [{ journeyName: "RE 5" }, undefined],
    [{ journeyNumber: 0, journeyName: "Sonderzug" }, undefined],
  ])("reads the train number of %j", async (transportAtStart, trainNumber) => {
    mockPositions({ positions: [liveEntry({ info: { transportAtStart } })] }, { positions: [] });

    const result = await registerProvider().getVehiclePositions([5.87, 47.27, 15.04, 55.06]);
    expect(result.data[0]?.trainNumber).toBe(trainNumber);
  });

  it("returns no data when credentials are not configured", async () => {
    const ctx = createMockIntegrationContext({
      id: "live-transit-db-ris",
      manifest: { dataSources: [] } as never,
    });
    setup(ctx);
    const result = await ctx.registered.realtime[0]?.getVehiclePositions?.([
      5.87, 47.27, 15.04, 55.06,
    ]);
    expect(result?.data).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
