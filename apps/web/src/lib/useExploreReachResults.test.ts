import type { TransitReachabilityCheckResult } from "@openmapx/core";
import { apiClient, useCategorySearchStore, useExploreResults } from "@openmapx/core";
import { describe, expect, it, vi } from "vitest";
import { createQueryWrapper, renderHook, waitFor } from "@/test";
import { useExploreReachResults } from "./useExploreReachResults";

vi.mock("next-intl", async () =>
  (await import("@/test/intl")).mockNextIntl({ useLocale: () => "de" }),
);

import { applyExactTransitReachability, restoreProviderOrder } from "./useExploreReachResults";

const places = [
  { id: "a", coordinates: [13.4, 52.5] as const },
  { id: "b", coordinates: [13.5, 52.6] as const },
];

const result = (
  results: TransitReachabilityCheckResult["results"],
): TransitReachabilityCheckResult => ({
  queryTime: "2026-08-30T10:00:00.000Z",
  results,
});

describe("exact Explore transit mask", () => {
  it("applies a complete exact result, including a valid zero-result mask", () => {
    expect(
      applyExactTransitReachability(
        places,
        result([
          { id: "a", durationSeconds: 600, reachable: true },
          { id: "b", durationSeconds: null, reachable: false },
        ]),
      ),
    ).toEqual([places[0]]);
    expect(
      applyExactTransitReachability(
        places,
        result([
          { id: "a", durationSeconds: null, reachable: false },
          { id: "b", durationSeconds: null, reachable: false },
        ]),
      ),
    ).toEqual([]);
  });

  it("rejects missing, duplicate, and stale destination IDs", () => {
    expect(
      applyExactTransitReachability(
        places,
        result([{ id: "a", durationSeconds: 600, reachable: true }]),
      ),
    ).toBeNull();
    expect(
      applyExactTransitReachability(
        places,
        result([
          { id: "a", durationSeconds: 600, reachable: true },
          { id: "a", durationSeconds: 700, reachable: true },
        ]),
      ),
    ).toBeNull();
    expect(
      applyExactTransitReachability(
        places,
        result([
          { id: "a", durationSeconds: 600, reachable: true },
          { id: "old-b", durationSeconds: 700, reachable: true },
        ]),
      ),
    ).toBeNull();
  });
});

describe("provider order after reach filtering", () => {
  it("restores original rank within the returned reachable subset", () => {
    const provider: [{ id: string }, { id: string }, { id: string }, { id: string }] = [
      { id: "far" },
      { id: "outside" },
      { id: "near" },
      { id: "capped-out" },
    ];
    expect(restoreProviderOrder(provider, [provider[2], provider[0]])).toEqual([
      provider[0],
      provider[2],
    ]);
  });
});

it("shares the localized text search between the reach mask and localized Explore observers", async () => {
  const get = vi.spyOn(apiClient, "get").mockResolvedValue({ results: [], partial: false });
  const search = useCategorySearchStore.getState();
  search.setExploreText("museum");
  search.setSearchBbox({ south: 50, north: 51, west: 7, east: 8 });
  try {
    const { result, unmount } = renderHook(
      () => [useExploreReachResults(), useExploreResults("de")],
      { wrapper: createQueryWrapper() },
    );
    await waitFor(() => expect(result.current.map((r) => r.filtered)).toEqual([[], []]));
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0]?.[1]).toMatchObject({ lang: "de" });
    unmount();
  } finally {
    get.mockRestore();
    search.clearCategory();
  }
});
