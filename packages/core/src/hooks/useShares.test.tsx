import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configureApiClient } from "../api/client";
import type { OwnerShare } from "../types/share";
import {
  sharedListIds,
  useAcceptListInvite,
  useCreateShare,
  useListGrants,
  useReceivedListPlaces,
  useReceivedLists,
  useRevokeListGrant,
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
    return Response.json({ shares: [], grants: [] }, { headers });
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
  const fetcher = vi.fn(async () => Response.json({ shares: [], grants: [] }, { headers }));
  vi.stubGlobal("fetch", fetcher);
  client.setQueryData(["shares", "user-b"], { shares: [{ id: "someone else's" }], grants: [] });
  const { result, rerender } = renderHook(() => useShares(), { wrapper });
  await waitFor(() => expect(result.current.data).toEqual([]));
  session.userId = null;
  rerender();
  expect(result.current.data).toBeUndefined();
  expect(fetcher).toHaveBeenCalledOnce();
});
it("counts a list as shared while an unexpired link names it or an account has access", () => {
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
  const grant = { id: "grant", listId: "granted", recipientName: "Friend", createdAt: at };
  expect(sharedListIds(undefined, [], now)).toBeUndefined();
  expect(sharedListIds([], undefined, now)).toBeUndefined();
  expect([
    ...(sharedListIds(
      [
        link("open", null),
        link("later", "2026-12-11T00:00:00.000Z"),
        link("expired", "2026-12-09T00:00:00.000Z"),
      ],
      [grant],
      now,
    ) ?? []),
  ]).toEqual(["open", "later", "granted"]);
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

it("reads a received list until its owner ends the access, then says it is gone", async () => {
  const listId = "0193e4a0-0000-7000-8000-000000000001";
  const place = {
    id: "0193e4a0-0000-7000-8000-000000000101",
    listId,
    name: "Lake",
    address: null,
    lat: 52,
    lng: 13,
    placeId: null,
  };
  let granted = false;
  const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(input);
    if (init?.method === "POST") {
      granted = true;
      return Response.json({ listId }, { headers });
    }
    if (init?.method === "DELETE") {
      granted = false;
      return Response.json({ ok: true }, { headers });
    }
    if (pathname.endsWith("/places"))
      return granted
        ? Response.json({ places: [place] }, { headers })
        : Response.json({ error: "List not found" }, { status: 404, headers });
    const list = { id: listId, name: "Trip", icon: null, placeCount: 1 };
    return Response.json(
      {
        lists: granted
          ? [{ ...list, grantId: "0193e4a0-0000-7000-8000-000000000901", ownerName: "Owner" }]
          : [],
      },
      { headers },
    );
  });
  vi.stubGlobal("fetch", fetcher);
  const { result } = renderHook(
    () => ({
      lists: useReceivedLists(),
      places: useReceivedListPlaces(listId),
      accept: useAcceptListInvite(),
      end: useRevokeListGrant(),
    }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.places.data).toBeNull());
  await act(async () => {
    expect(await result.current.accept.mutateAsync("A".repeat(43))).toEqual({ listId });
  });
  await waitFor(() => expect(result.current.places.data).toEqual([place]));
  expect(result.current.lists.data).toMatchObject([{ id: listId, ownerName: "Owner" }]);
  await act(async () => {
    await result.current.end.mutateAsync("0193e4a0-0000-7000-8000-000000000901");
  });
  await waitFor(() => expect(result.current.places.data).toBeNull());
  expect(result.current.lists.data).toEqual([]);
});

it("reads links and the accounts with access in one request", async () => {
  const grant = {
    id: "0193e4a0-0000-7000-8000-000000000901",
    listId: "0193e4a0-0000-7000-8000-000000000001",
    recipientName: "Friend",
    createdAt: "2026-12-10T12:00:00.000Z",
  };
  const fetcher = vi.fn(async () => Response.json({ shares: [], grants: [grant] }, { headers }));
  vi.stubGlobal("fetch", fetcher);
  const { result } = renderHook(() => ({ shares: useShares(), grants: useListGrants() }), {
    wrapper,
  });
  await waitFor(() => expect(result.current.grants.data).toEqual([grant]));
  expect(result.current.shares.data).toEqual([]);
  expect(fetcher).toHaveBeenCalledOnce();
});
