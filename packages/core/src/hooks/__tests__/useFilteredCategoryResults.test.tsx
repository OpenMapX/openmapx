import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "../../api/client";
import type { OverpassFilter } from "../../places/overpassFilter";
import { useCategorySearchStore } from "../../stores/categorySearchStore";
import { useOpeningHoursStore } from "../../stores/openingHoursStore";
import { createQueryWrapper } from "../../test/queryWrapper";
import type { CategoryPlace } from "../../types/category";
import type { BoundingBox } from "../../types/geometry";
import { useFilteredCategoryResults } from "../useFilteredCategoryResults";

const bbox: BoundingBox = { south: 52.4, west: 13.3, north: 52.6, east: 13.5 };

const adHocFilter: OverpassFilter = {
  selectors: [{ tags: [{ key: "amenity", op: "=", value: "pharmacy" }] }],
};

function makePlace(id: string, isOpen: boolean): CategoryPlace {
  return {
    id,
    name: `Place ${id}`,
    coordinates: [13.4, 52.5] as [number, number],
    isOpen,
    openingHoursInfo: { status: { isOpen } },
  } as unknown as CategoryPlace;
}

describe("useFilteredCategoryResults — ad-hoc mode", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useCategorySearchStore.getState().clearCategory();
    useOpeningHoursStore.getState().reset();
  });

  it("in ad-hoc mode: fetches via useFilterSearch (apiClient.post) and returns results", async () => {
    const openPlace = makePlace("osm:node/1", true);
    const response = { results: [openPlace], partial: false };
    vi.spyOn(apiClient, "post").mockResolvedValue(response as never);
    vi.spyOn(apiClient, "get").mockResolvedValue({ results: [], partial: false } as never);

    useCategorySearchStore.setState({ searchBbox: bbox });
    useCategorySearchStore.getState().setAdHocFilter(adHocFilter, "Pharmacies");

    const { result } = renderHook(() => useFilteredCategoryResults(), {
      wrapper: createQueryWrapper(),
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.rawResults).toEqual([openPlace]);
    expect(apiClient.post).toHaveBeenCalled();
  });

  it("keeps unknown hours visible under Open now and drops confirmed closures", async () => {
    const openPlace = makePlace("osm:node/1", true);
    const closedPlace = makePlace("osm:node/2", false);
    const unknown = { ...makePlace("osm:node/3", false), openingHours: "by appointment" };
    const missing = { id: "osm:node/4", name: "No schedule", coordinates: [13.4, 52.5] };
    const response = { results: [openPlace, closedPlace, unknown, missing], partial: false };
    vi.spyOn(apiClient, "post").mockResolvedValue(response as never);
    vi.spyOn(apiClient, "get").mockResolvedValue({ results: [], partial: false } as never);

    useOpeningHoursStore.getState().setOpeningHoursFilter("open_now");
    useCategorySearchStore.setState({ searchBbox: bbox });
    useCategorySearchStore.getState().setAdHocFilter(adHocFilter, "Pharmacies open now");

    const { result } = renderHook(() => useFilteredCategoryResults(), {
      wrapper: createQueryWrapper(),
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.filtered).toMatchObject([
      { id: openPlace.id },
      { id: unknown.id, openingHoursInfo: { status: { isUnknown: true } } },
      missing,
    ]);
    expect(result.current.filtered).not.toContainEqual(closedPlace);
  });

  it("in ad-hoc mode: facet filters are NOT applied (server already filtered by tag)", async () => {
    const openPlace = makePlace("osm:node/1", true);
    const response = { results: [openPlace], partial: false };
    vi.spyOn(apiClient, "post").mockResolvedValue(response as never);
    vi.spyOn(apiClient, "get").mockResolvedValue({ results: [], partial: false } as never);

    useCategorySearchStore.setState({ searchBbox: bbox });
    useCategorySearchStore.getState().setAdHocFilter(adHocFilter, "Pharmacies");

    const { useCategoryFacetStore } = await import("../../stores/categoryFacetStore");
    useCategoryFacetStore.setState({ selections: { wheelchairAccessible: ["on"] } });

    const { result } = renderHook(() => useFilteredCategoryResults(), {
      wrapper: createQueryWrapper(),
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.filtered).toEqual([openPlace]);
  });

  it("in normal category mode: categorySearch is used, not filterSearch", async () => {
    const place = makePlace("osm:node/99", true);
    const categoryResponse = { results: [place], partial: false };
    const postSpy = vi
      .spyOn(apiClient, "post")
      .mockResolvedValue({ results: [], partial: false } as never);
    vi.spyOn(apiClient, "get").mockResolvedValue(categoryResponse as never);

    useCategorySearchStore.setState({ searchBbox: bbox });
    useCategorySearchStore.getState().setActiveCategory("cafes" as never);

    const { result } = renderHook(() => useFilteredCategoryResults(), {
      wrapper: createQueryWrapper(),
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    expect(result.current.rawResults).toEqual([place]);
    expect(postSpy).not.toHaveBeenCalled();
  });
});
