import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClientError, apiClient } from "../api/client";
import type { LngLat } from "../types/geometry";
import { useDirections } from "./useDirections";
import { useEvDirections } from "./useEvDirections";

afterEach(() => vi.restoreAllMocks());

const waypoints: LngLat[] = [
  [13.4, 52.5],
  [-9.1, 38.7],
];

const hooks = {
  useDirections: () => useDirections({ waypoints, lang: "en" }),
  useEvDirections: () => useEvDirections({ waypoints } as Parameters<typeof useEvDirections>[0]),
};

it.each([
  { hook: "useDirections", status: 422, asked: 1 },
  { hook: "useDirections", status: 503, asked: 2 },
  { hook: "useEvDirections", status: 422, asked: 1 },
  { hook: "useEvDirections", status: 503, asked: 2 },
] as const)("$hook asks $asked time(s) after status $status", async ({ hook, status, asked }) => {
  const refuse = () => Promise.reject(new ApiClientError(status, {}, null));
  const get = vi.spyOn(apiClient, "get").mockImplementation(refuse);
  const post = vi.spyOn(apiClient, "post").mockImplementation(refuse);
  // The web app's default.
  const client = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 0 } } });
  const { result } = renderHook(hooks[hook], {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect(get.mock.calls.length + post.mock.calls.length).toBe(asked);
});
