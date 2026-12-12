import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClientError, apiClient } from "../../api/client";
import { API_ENDPOINTS } from "../../api/endpoints";
import { useCategoryFacetStore } from "../../stores/categoryFacetStore";
import { useCategorySearchStore } from "../../stores/categorySearchStore";
import { useMapStore } from "../../stores/mapStore";
import { useNlpSearchStore } from "../../stores/nlpSearchStore";
import { useOpeningHoursStore } from "../../stores/openingHoursStore";
import { createQueryWrapper, createTestQueryClient } from "../../test/queryWrapper";
import { createPlace } from "../../types/placeIds";
import { useCategorySearch } from "../useCategorySearch";
import { useExploreResults } from "../useExploreResults";

const bbox = { west: 13.3, south: 52.4, east: 13.5, north: 52.6 };
const filter = { selectors: [{ tags: [{ key: "amenity", op: "=" as const, value: "cafe" }] }] };
const success = { results: [], partial: false };
const areaError = new ApiClientError(
  422,
  { error: "Area too large", code: "AREA_TOO_LARGE" },
  null,
);

describe("useExploreResults retry", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useNlpSearchStore.getState().clear();
    useCategorySearchStore.getState().clearCategory();
    useCategoryFacetStore.getState().reset();
    useOpeningHoursStore.getState().reset();
    useMapStore.getState().setUserLocation(null);
  });

  it("uses a live location fix ahead of area center without following ordinary map movement", () => {
    useCategorySearchStore.getState().setActiveCategory("restaurants");
    useCategorySearchStore.getState().setSearchBbox(bbox);
    vi.spyOn(apiClient, "get").mockResolvedValue(success);
    const { result } = renderHook(() => useExploreResults(), { wrapper: createQueryWrapper() });
    expect(result.current.distanceReference).toEqual({
      kind: "search_area_center",
      coordinates: [13.4, 52.5],
    });

    act(() => {
      useCategorySearchStore.getState().setMapMoved(true);
    });
    expect(result.current.distanceReference?.coordinates).toEqual([13.4, 52.5]);

    act(() => useMapStore.getState().setUserLocation([13.41, 52.51]));
    expect(result.current.distanceReference).toEqual({
      kind: "user_location",
      coordinates: [13.41, 52.51],
    });

    act(() => useCategorySearchStore.getState().setSearchBbox({ ...bbox, east: 13.7 }));
    expect(result.current.distanceReference?.coordinates).toEqual([13.41, 52.51]);

    act(() => useMapStore.getState().setUserLocation(null));
    expect(result.current.distanceReference?.coordinates).toEqual([13.5, 52.5]);
  });

  it("ignores a retained NLP distance intent after starting an ordinary category search", async () => {
    const nlpFilter = {
      selectors: [{ tags: [{ key: "amenity", op: "=" as const, value: "cafe" }] }],
    };
    useNlpSearchStore.getState().activate(
      {
        filter: nlpFilter,
        spatial_constraint: { type: "near_coordinates", lng: 0, lat: 0 },
        time_constraint: null,
        sort_by: "distance",
        unmapped_attributes: [],
        confidence: 1,
        explanation: "cafes",
      },
      bbox,
      "test",
    );
    useCategorySearchStore.getState().setAdHocFilter(nlpFilter, "cafes", { source: "nlp" });
    useCategorySearchStore.getState().setActiveCategory("restaurants");
    useCategorySearchStore.getState().setSearchBbox(bbox);
    vi.spyOn(apiClient, "get").mockResolvedValue({
      results: [
        { id: "first", name: "First", coordinates: [13.45, 52.55] },
        { id: "second", name: "Second", coordinates: [13.4, 52.5] },
      ],
      partial: false,
    });

    const { result } = renderHook(() => useExploreResults(), { wrapper: createQueryWrapper() });
    await waitFor(() => expect(result.current.filtered?.length).toBe(2));
    expect(result.current.filtered?.map((place) => place.id)).toEqual(["first", "second"]);
    expect(result.current.distanceReference).toEqual({
      kind: "search_area_center",
      coordinates: [13.4, 52.5],
    });
  });

  it("uses an active NLP coordinate origin for its requested distance order", async () => {
    const nlpFilter = {
      selectors: [{ tags: [{ key: "amenity", op: "=" as const, value: "cafe" }] }],
    };
    useNlpSearchStore.getState().activate(
      {
        filter: nlpFilter,
        spatial_constraint: { type: "near_coordinates", lng: 13.45, lat: 52.55 },
        time_constraint: null,
        sort_by: "distance",
        unmapped_attributes: [],
        confidence: 1,
        explanation: "cafes",
      },
      bbox,
      "test",
    );
    useCategorySearchStore.getState().setAdHocFilter(nlpFilter, "cafes", { source: "nlp" });
    useCategorySearchStore.getState().setSearchBbox(bbox);
    vi.spyOn(apiClient, "post").mockResolvedValue({
      results: [
        { id: "far", name: "Far", coordinates: [13.3, 52.4] },
        { id: "near", name: "Near", coordinates: [13.45, 52.55] },
      ],
      partial: false,
    });

    const { result } = renderHook(() => useExploreResults(), { wrapper: createQueryWrapper() });
    await waitFor(() => expect(result.current.filtered?.length).toBe(2));
    expect(result.current.distanceReference).toEqual({
      kind: "search_origin",
      coordinates: [13.45, 52.55],
    });
    expect(result.current.filtered?.map((place) => place.id)).toEqual(["near", "far"]);
    expect(result.current.providerFiltered?.map((place) => place.id)).toEqual(["far", "near"]);

    act(() => {
      useCategorySearchStore
        .getState()
        .setAdHocFilter({ ...nlpFilter, require: [] }, "cafes", { preserveSearch: true });
      useMapStore.getState().setUserLocation([13.3, 52.4]);
    });
    expect(result.current.distanceReference).toEqual({
      kind: "search_origin",
      coordinates: [13.45, 52.55],
    });
    expect(result.current.defaultSort).toBe("distance");

    act(() => useCategorySearchStore.getState().setAdHocFilter({ ...nlpFilter }, "ordinary"));
    await waitFor(() => expect(result.current.filtered?.length).toBe(2));
    expect(result.current.defaultSort).toBeUndefined();
    expect(result.current.distanceReference).toEqual({
      kind: "user_location",
      coordinates: [13.3, 52.4],
    });
    expect(result.current.filtered?.map((place) => place.id)).toEqual(["far", "near"]);
  });

  it("exposes an ordinary category failure, then retries the same category and bounds", async () => {
    useCategorySearchStore.getState().setActiveCategory("restaurants");
    useCategorySearchStore.getState().setSearchBbox(bbox);
    const get = vi
      .spyOn(apiClient, "get")
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(success);
    const post = vi.spyOn(apiClient, "post");

    const { result } = renderHook(() => useExploreResults(), { wrapper: createQueryWrapper() });
    await waitFor(() => expect(result.current.isError).toBe(true), { timeout: 5_000 });
    await act(async () => {
      await result.current.refetch();
    });

    await waitFor(() => expect(result.current.filtered).toEqual([]));
    expect(get).toHaveBeenCalledTimes(4);
    expect(get).toHaveBeenNthCalledWith(
      4,
      API_ENDPOINTS.categorySearch,
      expect.objectContaining({ category: "restaurants", west: "13.3", east: "13.5" }),
      expect.anything(),
    );
    expect(post).not.toHaveBeenCalled();
    expect(useCategorySearchStore.getState().searchBbox).toEqual(bbox);
  }, 10_000);

  it("exposes an ordinary ad-hoc failure, then retries without activating a catalog category", async () => {
    useCategorySearchStore.getState().setAdHocFilter(filter, "Cafes");
    useCategorySearchStore.getState().setSearchBbox(bbox);
    const post = vi
      .spyOn(apiClient, "post")
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(success);
    const get = vi.spyOn(apiClient, "get");

    const { result } = renderHook(() => useExploreResults(), { wrapper: createQueryWrapper() });
    await waitFor(() => expect(result.current.isError).toBe(true), { timeout: 5_000 });
    await act(async () => {
      await result.current.refetch();
    });

    await waitFor(() => expect(result.current.filtered).toEqual([]));
    expect(post).toHaveBeenCalledTimes(4);
    expect(post).toHaveBeenNthCalledWith(
      4,
      API_ENDPOINTS.poiFilter,
      expect.objectContaining({ filter, west: bbox.west, east: bbox.east }),
      expect.anything(),
    );
    expect(get).not.toHaveBeenCalled();
    expect(useCategorySearchStore.getState().activeCategory).toBe("nlp:filter");
  }, 10_000);

  // A slow primary or a 35s primary timeout plus 33s on the mirror.
  it.each([23_000, 68_000])(
    "allows a %dms response once but cancels abandoned work",
    async (delay) => {
      vi.useFakeTimers();
      const client = createTestQueryClient();
      const signals: AbortSignal[] = [];
      vi.stubGlobal("fetch", (_url: string, { signal }: { signal: AbortSignal }) => {
        signals.push(signal);
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(Response.json(success)), delay);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(signal.reason);
          });
        });
      });
      try {
        const search = useCategorySearchStore.getState();
        search.setExploreText("cafes");
        search.setSearchBbox(bbox);
        const { result, unmount } = renderHook(() => useExploreResults(), {
          wrapper: createQueryWrapper(client),
        });
        await act(async () => vi.advanceTimersByTimeAsync(delay + 1000));
        expect(signals).toHaveLength(1);
        expect(result.current.rawResults).toEqual([]);
        act(() => search.setSearchBbox({ ...bbox, east: 13.6 }));
        expect(signals).toHaveLength(2);
        unmount();
        expect(signals.map((s) => s.aborted)).toEqual([false, true]);
      } finally {
        client.clear();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it("continues background recovery for a fixed navigation corridor with no manual retry", async () => {
    vi.useFakeTimers();
    const client = createTestQueryClient();
    try {
      const get = vi
        .spyOn(apiClient, "get")
        .mockRejectedValueOnce(areaError)
        .mockResolvedValue(success);
      const { result, unmount } = renderHook(() => useCategorySearch("restaurants", bbox, "de"), {
        wrapper: createQueryWrapper(client),
      });
      await act(async () => vi.advanceTimersByTimeAsync(61_000));
      expect(get).toHaveBeenCalledTimes(2);
      expect(result.current.data).toEqual(success);
      unmount();
    } finally {
      client.clear();
      vi.useRealTimers();
    }
  });

  it("refreshes a fixed nearby text search when the user cannot shrink the box", async () => {
    vi.useFakeTimers();
    const client = createTestQueryClient();
    try {
      const search = useCategorySearchStore.getState();
      search.setAnchor(
        createPlace({
          primaryScheme: "osm",
          ids: { osm: "node/123" },
          name: "Anchor",
          address: "",
          coordinates: [13.4, 52.5],
        }),
      );
      search.setSearchBbox(bbox);
      search.setExploreText("cafes");
      const get = vi
        .spyOn(apiClient, "get")
        .mockRejectedValueOnce(areaError)
        .mockResolvedValue(success);
      const { result, unmount } = renderHook(() => useExploreResults(), {
        wrapper: createQueryWrapper(client),
      });
      await act(async () => vi.advanceTimersByTimeAsync(61_000));
      expect(get).toHaveBeenCalledTimes(2);
      expect(result.current.rawResults).toEqual([]);
      unmount();
    } finally {
      client.clear();
      vi.useRealTimers();
    }
  });

  it("shares the area's timeout budget across slow 503 retries", async () => {
    vi.useFakeTimers();
    const client = createTestQueryClient();
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_url: string, { signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(
          () => resolve(Response.json({ code: "OVERPASS_UNAVAILABLE" }, { status: 503 })),
          35_000,
        );
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(signal.reason);
        });
      });
    });
    try {
      const search = useCategorySearchStore.getState();
      search.setActiveCategory("restaurants");
      search.setSearchBbox(bbox);
      const { result, unmount } = renderHook(() => useExploreResults(), {
        wrapper: createQueryWrapper(client),
      });
      await act(async () => vi.advanceTimersByTimeAsync(76_000));
      expect(signals.map((s) => s.aborted)).toEqual([false, false, true]);
      expect(result.current.error).toMatchObject({ code: "timeout" });
      unmount();
    } finally {
      client.clear();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("keeps refreshing a previously successful area after one rejected refresh", async () => {
    vi.useFakeTimers();
    const client = createTestQueryClient();
    try {
      const search = useCategorySearchStore.getState();
      search.setExploreText("cafes");
      search.setSearchBbox(bbox);
      const get = vi
        .spyOn(apiClient, "get")
        .mockResolvedValueOnce(success)
        .mockRejectedValueOnce(areaError)
        .mockResolvedValue(success);
      const { result, unmount } = renderHook(() => useExploreResults(), {
        wrapper: createQueryWrapper(client),
      });
      await act(async () => vi.advanceTimersByTimeAsync(61_000));
      expect(result.current.error).toBe(areaError);
      expect(get).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(61_000));
      expect(get).toHaveBeenCalledTimes(3);
      expect(result.current.error).toBeNull();
      unmount();
    } finally {
      client.clear();
      vi.useRealTimers();
    }
  });

  it.each(["category", "filter", "text"])(
    "stops %s retries and interval polling after an initial AREA_TOO_LARGE",
    async (mode) => {
      vi.useFakeTimers();
      const client = createTestQueryClient();
      client.setDefaultOptions({ queries: { retry: 1 } });
      try {
        const search = useCategorySearchStore.getState();
        if (mode === "text") search.setExploreText("cafes");
        else if (mode === "filter") search.setAdHocFilter(filter, "Cafes");
        else search.setActiveCategory("restaurants");
        search.setSearchBbox(bbox);
        const request = vi
          .spyOn(apiClient, mode === "filter" ? "post" : "get")
          .mockRejectedValue(areaError);
        const { result, unmount } = renderHook(() => useExploreResults(), {
          wrapper: createQueryWrapper(client),
        });
        await act(async () => vi.advanceTimersByTimeAsync(125_000));
        expect(result.current.error).toBe(areaError);
        expect(request).toHaveBeenCalledTimes(1);
        request.mockResolvedValue(success);
        await act(async () => {
          await result.current.refetch();
        });
        await act(async () => vi.advanceTimersByTimeAsync(61_000));
        expect(result.current.filtered).toEqual([]);
        expect(request).toHaveBeenCalledTimes(3);
        unmount();
      } finally {
        client.clear();
        vi.useRealTimers();
      }
    },
  );

  it("does not automatically retry an oversized category area", async () => {
    useCategorySearchStore.getState().setActiveCategory("restaurants");
    useCategorySearchStore.getState().setSearchBbox(bbox);
    const get = vi.spyOn(apiClient, "get").mockRejectedValue(areaError);

    const { result } = renderHook(() => useExploreResults(), { wrapper: createQueryWrapper() });
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(get).toHaveBeenCalledTimes(1);
  });

  it("does not automatically retry an oversized ad-hoc area", async () => {
    useCategorySearchStore.getState().setAdHocFilter(filter, "Cafes");
    useCategorySearchStore.getState().setSearchBbox(bbox);
    const post = vi.spyOn(apiClient, "post").mockRejectedValue(areaError);

    const { result } = renderHook(() => useExploreResults(), { wrapper: createQueryWrapper() });
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(post).toHaveBeenCalledTimes(1);
  });

  it("retries a failed text query without starting category or ad-hoc requests", async () => {
    useCategorySearchStore.getState().setExploreText("coffee shops");
    useCategorySearchStore.getState().setSearchBbox(bbox);
    const get = vi
      .spyOn(apiClient, "get")
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(success);
    const post = vi.spyOn(apiClient, "post");

    const { result } = renderHook(() => useExploreResults(), { wrapper: createQueryWrapper() });
    await waitFor(() => expect(result.current.isError).toBe(true), { timeout: 5000 });
    await act(async () => {
      await result.current.refetch();
    });

    await waitFor(() => expect(result.current.filtered).toEqual([]));
    expect(get).toHaveBeenCalledTimes(3);
    expect(get).toHaveBeenNthCalledWith(
      3,
      API_ENDPOINTS.textSearch,
      expect.objectContaining({ q: "coffee shops", west: "13.3", east: "13.5" }),
      expect.anything(),
    );
    expect(post).not.toHaveBeenCalled();
    expect(useCategorySearchStore.getState().mode).toBe("text");
  });
});
