import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "../api/client";
import { API_ENDPOINTS } from "../api/endpoints";
import { createQueryWrapper } from "../test/queryWrapper";
import { useSearchSuggestions } from "./useSearchSuggestions";

describe("useSearchSuggestions", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("sends locale, country, rounded map proximity and floored zoom", async () => {
    const response = { suggestions: [], attributions: [], partial: false };
    const get = vi.spyOn(apiClient, "get").mockResolvedValue(response as never);

    const { result } = renderHook(
      () => useSearchSuggestions("UNCC", "en", [-80.734, 35.307], 8, 12.8, "us"),
      {
        wrapper: createQueryWrapper(),
      },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(get).toHaveBeenCalledWith(
      API_ENDPOINTS.searchSuggestions,
      {
        q: "UNCC",
        lang: "en",
        lng: "-80.73",
        lat: "35.31",
        limit: "8",
        zoom: "12",
        country: "us",
      },
      expect.objectContaining({ signal: expect.anything(), timeoutMs: 8_000 }),
    );
  });

  it("shares cached results across equivalent normalized queries", async () => {
    const response = { suggestions: [], attributions: [], partial: false };
    const get = vi.spyOn(apiClient, "get").mockResolvedValue(response as never);
    const { rerender, result } = renderHook(
      ({ query }) => useSearchSuggestions(query, "en", null, 8),
      { initialProps: { query: "Berlin Hbf" }, wrapper: createQueryWrapper() },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    rerender({ query: "  berlin  hbf  " });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("keeps uppercase acronym input apart from the same letters in lowercase", async () => {
    const response = { suggestions: [], attributions: [], partial: false };
    const get = vi.spyOn(apiClient, "get").mockResolvedValue(response as never);
    const { rerender, result } = renderHook(
      ({ query }) => useSearchSuggestions(query, "en", null, 8),
      { initialProps: { query: "UNCC" }, wrapper: createQueryWrapper() },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    rerender({ query: "uncc" });

    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  });

  it("keeps no earlier answer under text too short to ask about", async () => {
    const response = { suggestions: [{ id: "berlin" }], attributions: [], partial: false };
    vi.spyOn(apiClient, "get").mockResolvedValue(response as never);
    const { rerender, result } = renderHook(
      ({ query }) => useSearchSuggestions(query, "en", null, 8),
      { initialProps: { query: "Berlin" }, wrapper: createQueryWrapper() },
    );
    await waitFor(() => expect(result.current.data).toEqual(response));
    rerender({ query: "x" });
    expect(result.current.data).toBeUndefined();
    rerender({ query: "Paris" });
    expect(result.current.data).toBeUndefined();
  });

  it("keeps the last answer while the same text is typed on", async () => {
    const response = { suggestions: [{ id: "berlin" }], attributions: [], partial: false };
    let release: (value: unknown) => void = () => {};
    vi.spyOn(apiClient, "get")
      .mockResolvedValueOnce(response as never)
      .mockReturnValueOnce(new Promise((resolve) => (release = resolve)) as never);
    const { rerender, result } = renderHook(
      ({ query }) => useSearchSuggestions(query, "en", null, 8),
      { initialProps: { query: "Berl" }, wrapper: createQueryWrapper() },
    );
    await waitFor(() => expect(result.current.data).toEqual(response));
    rerender({ query: "Berlin" });
    expect(result.current.data).toEqual(response);
    expect(result.current.isPlaceholderData).toBe(true);
    release(response);
  });

  it.each([" A- ", " ﬀ "])("requests %s when either prefix gate passes", async (query) => {
    const get = vi.spyOn(apiClient, "get").mockResolvedValue({} as never);
    renderHook(() => useSearchSuggestions(query, "de", null), { wrapper: createQueryWrapper() });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  });

  it("skips a prefix too short for every provider", () => {
    const get = vi.spyOn(apiClient, "get").mockResolvedValue({} as never);

    const { result } = renderHook(() => useSearchSuggestions(" - ", "de", null, 8), {
      wrapper: createQueryWrapper(),
    });

    expect(result.current.fetchStatus).toBe("idle");
    expect(get).not.toHaveBeenCalled();
  });
});
