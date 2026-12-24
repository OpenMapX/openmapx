import type { Place } from "@motis-project/motis-client";
import { createMotisInstance } from "@openmapx/mobility-core/motis-client";
import { describe, expect, it, vi } from "vitest";

const { stops } = vi.hoisted(() => ({ stops: vi.fn() }));
vi.mock("@motis-project/motis-client", async (original) => ({
  ...(await original<typeof import("@motis-project/motis-client")>()),
  stops,
}));

import { getStopsNearby } from "../adapter";

const instance = createMotisInstance({
  baseUrl: "http://motis.test",
  prefix: "mo:",
  provider: "mo",
});

function platform(stopId: string, name: string, extra: Partial<Place> = {}): Place {
  return { name, stopId, lat: 59.3195, lon: 18.0723, level: 0, modes: ["SUBWAY"], ...extra };
}

describe("MOTIS stops around a place", () => {
  it("lists a station once, by its own id and with the modes of all its platforms", async () => {
    stops.mockResolvedValue({
      data: [
        platform("se_1a", "Slussen", { parentId: "se_1" }),
        platform("se_1b", "Slussen", { parentId: "se_1", modes: ["BUS"] }),
        platform("se_2", "Slussen kajen", { modes: ["FERRY"] }),
      ],
    });
    const nearby = await getStopsNearby(instance, 59.3195, 18.0723, 500);
    expect(nearby.map(({ id, name, modes }) => [id, name, modes])).toEqual([
      ["mo:se_1", "Slussen", ["subway", "bus"]],
      ["mo:se_2", "Slussen kajen", ["ferry"]],
    ]);
  });

  it("covers the radius in every direction, also far north", async () => {
    stops.mockResolvedValue({ data: [] });
    await getStopsNearby(instance, 60, 18, 500);
    const { min, max } = stops.mock.lastCall?.[0].query;
    const [south, west] = min.split(",").map(Number);
    const [north, east] = max.split(",").map(Number);
    // A degree of longitude at 60° north is half as long as one of latitude.
    expect((north - south) * 111_320).toBeCloseTo(1_000, -2);
    expect((east - west) * 111_320 * 0.5).toBeCloseTo(1_000, -2);
  });
});
