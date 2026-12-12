import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configureApiClient } from "../api/client";
import type { OwnerShare } from "../types/share";
import {
  sharedListIds,
  useCreateShare,
  useRevokeShare,
  useRotateShare,
  useShares,
} from "./useShares";

const session = vi.hoisted(() => ({ userId: "user-a" as string | null }));
vi.mock("../auth/useSession", () => ({
  useSession: () => ({
    data: session.userId ? { user: { id: session.userId } } : null,
    isPending: false,
  }),
}));

let client: QueryClient;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
const headers = { "cache-control": "private, no-store", pragma: "no-cache", vary: "Cookie" };
beforeEach(() => {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  configureApiClient({ baseUrl: "https://sharing.example", credentials: "include" });
});
afterEach(() => {
  session.userId = "user-a";
  client.clear();
  vi.unstubAllGlobals();
});
it("rejects malformed owner success before publishing the query cache", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ shares: [{ id: "bad" }] }, { headers })),
  );
  const { result } = renderHook(() => useShares(), { wrapper });
  await waitFor(() => expect(result.current.isError).toBe(true));
  expect(client.getQueryData(["shares", "user-a"])).toBeUndefined();
});
it("returns the creation receipt and encodes opaque IDs for rotate/revoke", async () => {
  const token = "A".repeat(43),
    at = new Date().toISOString();
  const share = {
    id: "0193e4a0-0000-7000-8000-000000000701",
    targetType: "list",
    targetId: "0193e4a0-0000-7000-8000-000000000001",
    mode: "live",
    label: "Trip",
    createdAt: at,
    updatedAt: at,
    expiresAt: null,
  };
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json(
        { id: "0193e4a0-0000-7000-8000-000000000701", token, share },
        { status: 201, headers },
      ),
    )
    .mockResolvedValueOnce(Response.json({ token }, { headers }))
    .mockResolvedValueOnce(Response.json({ ok: true }, { headers }));
  vi.stubGlobal("fetch", fetcher);
  const { result } = renderHook(
    () => ({ create: useCreateShare(), rotate: useRotateShare(), revoke: useRevokeShare() }),
    { wrapper },
  );
  await act(async () => {
    expect(
      await result.current.create.mutateAsync({
        targetType: "list",
        targetId: "0193e4a0-0000-7000-8000-000000000001",
        mode: "live",
      }),
    ).toEqual({ id: "0193e4a0-0000-7000-8000-000000000701", token, share });
    await result.current.rotate.mutateAsync("a / café");
    await result.current.revoke.mutateAsync("a / café");
  });
  for (const [, init] of fetcher.mock.calls) {
    expect(new Headers(init?.headers).get("x-openmapx-expected-user")).toBe("user-a");
  }
  expect(fetcher.mock.calls[1]?.[0]).toBe(
    "https://sharing.example/api/shares/a%20%2F%20caf%C3%A9/rotate",
  );
  expect(fetcher.mock.calls[2]?.[0]).toBe("https://sharing.example/api/shares/a%20%2F%20caf%C3%A9");
});
it("refreshes owner inventory after a mutation even when the initial read is still pending", async () => {
  let firstSignal: AbortSignal | null | undefined;
  const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "DELETE") return Response.json({ ok: true }, { headers });
    if (!firstSignal) {
      firstSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        ),
      );
    }
    return Response.json({ shares: [] }, { headers });
  });
  vi.stubGlobal("fetch", fetcher);
  const { result } = renderHook(() => ({ read: useShares(), revoke: useRevokeShare() }), {
    wrapper,
  });
  await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
  await act(async () => {
    await result.current.revoke.mutateAsync("removed");
  });
  await waitFor(() => expect(result.current.read.data).toEqual([]));
  expect(firstSignal?.aborted).toBe(true);
});
it("keeps each owner's links apart and asks nothing while signed out", async () => {
  const fetcher = vi.fn(async () => Response.json({ shares: [] }, { headers }));
  vi.stubGlobal("fetch", fetcher);
  client.setQueryData(["shares", "user-b"], [{ id: "someone else's" }]);
  const { result, rerender } = renderHook(() => useShares(), { wrapper });
  await waitFor(() => expect(result.current.data).toEqual([]));
  session.userId = null;
  rerender();
  expect(result.current.data).toBeUndefined();
  expect(fetcher).toHaveBeenCalledOnce();
});
it("counts a list as shared while an unexpired link names it", () => {
  const at = "2026-12-10T12:00:00.000Z";
  const link = (targetId: string, expiresAt: string | null): OwnerShare => ({
    id: targetId,
    targetType: "list",
    targetId,
    mode: "live",
    label: "",
    createdAt: at,
    updatedAt: at,
    expiresAt,
  });
  const now = Date.parse(at);
  expect(sharedListIds(undefined, now)).toBeUndefined();
  expect([
    ...(sharedListIds(
      [
        link("open", null),
        link("later", "2026-12-11T00:00:00.000Z"),
        link("expired", "2026-12-09T00:00:00.000Z"),
      ],
      now,
    ) ?? []),
  ]).toEqual(["open", "later"]);
});

it("refuses offline share changes without pausing", async () => {
  const { result } = renderHook(() => useRevokeShare(), { wrapper });
  onlineManager.setOnline(false);
  try {
    act(() => result.current.mutate("share"));
    await waitFor(() => expect(result.current.isError).toBe(true));
  } finally {
    onlineManager.setOnline(true);
  }
});

import { onlineManager } from "@tanstack/react-query";
