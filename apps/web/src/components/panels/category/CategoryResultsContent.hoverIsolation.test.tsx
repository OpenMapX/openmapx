import type { CategoryPlace } from "@openmapx/core";
import { useCategorySearchStore } from "@openmapx/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileSheetContext } from "@/components/panels/sheet/sheetState";
import { MapProvider } from "@/integration-api/map/MapContext";
import { act, render } from "@/test";
import { createQueryWrapper, createTestQueryClient } from "@/test/query";

const state = vi.hoisted(() => ({
  rowRenders: 0,
  results: [] as CategoryPlace[],
}));

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

vi.mock("@/components/ui/ResultListItem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/ResultListItem")>();
  return {
    ...actual,
    ResultListItem: (props: Parameters<typeof actual.ResultListItem>[0]) => {
      state.rowRenders++;
      return actual.ResultListItem(props);
    },
  };
});

vi.mock("@/lib/useExploreReachResults", () => ({
  useExploreReachResults: () => ({
    filtered: state.results,
    providerFiltered: state.results,
    defaultSort: "relevance",
    isLoading: false,
    isError: false,
    error: null,
    partial: false,
    truncated: false,
    total: state.results.length,
    relaxed: [],
    isTransitCategory: false,
    refetch: vi.fn(),
    distanceReference: { kind: "user_location", coordinates: [11.576, 48.137] },
  }),
}));

vi.mock("./useCardEnrichment", () => ({
  useCardEnrichment: () => new Map(),
  cachedSummary: (_map: unknown, place: CategoryPlace) => ({
    id: place.id,
    rating: { stars: 4.5, count: 42, source: "osm" },
  }),
}));

import { CategoryResultsContent } from "./CategoryResultsContent";

function makePlaces(count: number): CategoryPlace[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `place-${i}`,
    name: `Cafe ${i}`,
    category: "cafe",
    address: `Street ${i}`,
    coordinates: [11.576 + i * 0.001, 48.137] as [number, number],
  }));
}

beforeEach(() => {
  state.rowRenders = 0;
  state.results = makePlaces(12);
  act(() => {
    useCategorySearchStore.getState().clearCategory();
    useCategorySearchStore.setState({ activeCategory: "cafes", hoveredCategoryPlaceId: null });
  });
});

afterEach(() => {
  act(() => useCategorySearchStore.getState().clearCategory());
});

describe("CategoryResultsContent hover isolation", () => {
  it("re-renders only the affected rows on hover transitions and reuses cached Intl.NumberFormat", () => {
    const queryClient = createTestQueryClient();
    const Wrapper = createQueryWrapper(queryClient);

    render(
      <Wrapper>
        <MapProvider>
          <MobileSheetContext.Provider
            value={{ detent: "mid", inSheet: true, isExpanded: true, snapTo: vi.fn() }}
          >
            <CategoryResultsContent />
          </MobileSheetContext.Provider>
        </MapProvider>
      </Wrapper>,
    );
    expect(state.rowRenders).toBe(12);

    const RealNumberFormat = Intl.NumberFormat;
    let nfConstructs = 0;
    Intl.NumberFormat = new Proxy(RealNumberFormat, {
      construct(target, args, newTarget) {
        nfConstructs++;
        return Reflect.construct(target, args, newTarget);
      },
    });

    try {
      state.rowRenders = 0;
      act(() => useCategorySearchStore.getState().setHoveredCategoryPlaceId("place-0"));
      expect(state.rowRenders).toBe(1);

      state.rowRenders = 0;
      act(() => useCategorySearchStore.getState().setHoveredCategoryPlaceId("place-1"));
      expect(state.rowRenders).toBe(2);

      state.rowRenders = 0;
      act(() => useCategorySearchStore.getState().setHoveredCategoryPlaceId(null));
      expect(state.rowRenders).toBe(1);

      expect(nfConstructs).toBe(0);
    } finally {
      Intl.NumberFormat = RealNumberFormat;
    }
  });
});
