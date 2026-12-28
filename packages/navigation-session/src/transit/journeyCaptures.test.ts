import type { ApiClient, ApiRequestOptions } from "@openmapx/core/navigation/api";
import { describe, expect, it } from "vitest";
import { fetchJourneyCaptures } from "./journeyCaptures";

const OPTIONS: ApiRequestOptions = { timeoutMs: 5_000 };

function tripIdFromPath(path: string): string {
  return decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
}

describe("fetchJourneyCaptures", () => {
  it("assembles captures by trip id", async () => {
    const client = {
      get: async (path: string) => {
        const tripId = tripIdFromPath(path);
        return { data: { stops: [{ stopId: `stop-${tripId}` }] } };
      },
    } as unknown as ApiClient;

    await expect(
      fetchJourneyCaptures(["trip-b", "trip-a"], client, OPTIONS),
    ).resolves.toMatchObject({
      journeys: {
        "trip-a": [{ stopId: "stop-trip-a" }],
        "trip-b": [{ stopId: "stop-trip-b" }],
      },
    });
  });

  it("keeps successful captures when one request fails", async () => {
    const client = {
      get: async (path: string) => {
        const tripId = tripIdFromPath(path);
        if (tripId === "trip-b") throw new Error("unavailable");
        return { data: { stops: [{ stopId: `stop-${tripId}` }] } };
      },
    } as unknown as ApiClient;

    await expect(
      fetchJourneyCaptures(["trip-a", "trip-b", "trip-c"], client, OPTIONS),
    ).resolves.toMatchObject({
      journeys: {
        "trip-a": [{ stopId: "stop-trip-a" }],
        "trip-b": undefined,
        "trip-c": [{ stopId: "stop-trip-c" }],
      },
    });
  });

  it("marks a response without a stop array as unavailable", async () => {
    const client = {
      get: async () => ({ data: { stops: "invalid" } }),
    } as unknown as ApiClient;

    await expect(fetchJourneyCaptures(["trip-a"], client, OPTIONS)).resolves.toMatchObject({
      journeys: {
        "trip-a": undefined,
      },
    });
  });
});
