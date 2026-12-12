import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { apiClient } from "../api/client";
import { createQueryWrapper } from "../test/queryWrapper";
import { useDataSourceMapContext, useDataSourceSearch } from "./useDataSources";

afterEach(() => vi.restoreAllMocks());

it("sends the same active filters to search and context while keeping the selection separate", async () => {
  const request = vi.spyOn(apiClient, "get").mockResolvedValue({ data: [], attributions: [] });
  const box = { west: 0, south: -1, east: 1, north: 0 };
  const filters = { show: false, min: 0, values: ["a"], none: [], absent: undefined, unset: null };
  renderHook(() => useDataSourceSearch("source", box, filters), { wrapper: createQueryWrapper() });
  renderHook(
    () => useDataSourceMapContext("source", box, filters, { providerIds: ["a"], systemIds: [] }),
    { wrapper: createQueryWrapper() },
  );
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  const common = {
    west: "0",
    south: "-1",
    east: "1",
    north: "0",
    filters: JSON.stringify({ show: false, min: 0, values: ["a"] }),
  };
  expect(request).toHaveBeenCalledWith(
    expect.stringMatching(/\/search$/),
    common,
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(request).toHaveBeenCalledWith(
    expect.stringMatching(/\/map-context$/),
    { ...common, options: JSON.stringify({ providerIds: ["a"] }) },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});
