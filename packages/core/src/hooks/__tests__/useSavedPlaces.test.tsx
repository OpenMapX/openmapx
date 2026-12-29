import { onlineManager } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryWrapper, createTestQueryClient } from "../../test/queryWrapper";

const session = vi.hoisted(() => ({ value: null as { user: { id: string } } | null }));
vi.mock("../../auth/useSession", () => ({ useSession: () => ({ data: session.value }) }));

import {
  useDeleteList,
  useImportPlaces,
  useIsSaved,
  useLabeledPlaces,
  useRemovePlace,
  useSavedJourneys,
  useSavedListOutdated,
  useSavedListPlaces,
  useSavedLists,
  useSaveJourney,
  useUpdatePlace,
} from "../useSavedPlaces";

const list = (id = "0193e4a0-0000-7000-8000-000000000001") => ({
  id,
  name: "Trip",
  icon: null,
  isPrivate: true,
  sortOrder: 0,
  placeCount: 0,
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: "2026-10-01T00:00:00Z",
});
const place = {
  id: "0193e4a0-0000-7000-8000-000000000101",
  listId: "0193e4a0-0000-7000-8000-000000000001",
  name: "Cafe",
  address: null,
  lat: 52,
  lng: 13,
  placeId: null,
  note: null,
  sortOrder: 0,
  createdAt: "2026-10-01T00:00:00Z",
};
function respond(handler: (url: URL, init: RequestInit) => unknown | Promise<unknown>) {
  const fetch = vi.fn(async (input: string, init: RequestInit) =>
    Response.json(await handler(new URL(input), init)),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
beforeEach(() => {
  vi.restoreAllMocks();
  session.value = { user: { id: "u1" } };
});
afterEach(() => vi.unstubAllGlobals());
describe("saved query acquisition", () => {
  it.each([200, 409])(
    "guards unavailable removal and refreshes the same owner's list on %s",
    async (status) => {
      const id = place.id;
      const unsupported = { id, state: "unsupported" as const };
      const initial = { journeys: [], unavailable: [unsupported], totalCount: 1 };
      const refreshed = { journeys: [], unavailable: [], totalCount: 0 };
      const writes: string[] = [];
      vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
        expect(new Headers(init.headers).get("x-openmapx-expected-user")).toBe("u1");
        if (init.method === "DELETE") {
          writes.push(new URL(input).pathname);
          return Response.json(
            status === 200
              ? { ok: true }
              : { error: "Refresh", code: "SAVED_JOURNEY_STATE_CHANGED" },
            { status },
          );
        }
        return Response.json(writes.length ? refreshed : initial);
      });
      const client = createTestQueryClient();
      const { result, unmount } = renderHook(
        () => ({ trips: useSavedJourneys(), write: useSaveJourney() }),
        { wrapper: createQueryWrapper(client) },
      );
      try {
        await waitFor(() => expect(result.current.trips.data).toEqual(initial));
        await act(async () => {
          const write = result.current.write.mutateAsync(unsupported);
          if (status === 409) await expect(write).rejects.toMatchObject({ status: 409 });
          else await expect(write).resolves.toEqual({ ok: true });
        });
        expect(writes).toEqual([`/api/saved/journeys/${id}/unavailable/unsupported`]);
        await waitFor(() => expect(result.current.trips.data).toEqual(refreshed));
      } finally {
        unmount();
        client.clear();
      }
    },
  );

  it("keeps another cookie owner's lists out of the signed-in cache", async () => {
    vi.stubGlobal("fetch", async (_input: string, init: RequestInit) => {
      const owner = new Headers(init.headers).get("x-openmapx-expected-user");
      return owner !== null && owner !== "u2"
        ? Response.json({ error: "Session changed" }, { status: 401 })
        : Response.json({ lists: [list()] });
    });
    const client = createTestQueryClient();
    const { result, unmount } = renderHook(() => useSavedLists(), {
      wrapper: createQueryWrapper(client),
    });
    try {
      await waitFor(() => expect(result.current.isFetched).toBe(true));
      expect(result.current.error).toMatchObject({ status: 401 });
      expect(client.getQueryData(["savedLists", "u1"])).toBeUndefined();
    } finally {
      unmount();
      client.clear();
    }
  });
  it("imports places and invalidates lists, target places and membership", async () => {
    const response = {
      listId: "0193e4a0-0000-7000-8000-000000000001",
      name: "Trip",
      imported: 1,
      skippedDuplicates: 0,
    };
    let wire: unknown;
    respond((url, init) => {
      expect(url.pathname).toBe("/api/saved/lists/import");
      expect(init.method).toBe("POST");
      expect(new Headers(init.headers).get("x-openmapx-expected-user")).toBe("u1");
      wire = JSON.parse(String(init.body));
      return response;
    });
    const client = createTestQueryClient();
    for (const key of [
      ["savedLists", "u1"],
      ["savedListPlaces", "u1", "0193e4a0-0000-7000-8000-000000000001"],
      ["savedCheck", "u1", "p1"],
    ])
      client.setQueryData(key, []);
    const { result, unmount } = renderHook(() => useImportPlaces(), {
      wrapper: createQueryWrapper(client),
    });
    const payload = { target: { name: "Trip" }, places: [{ name: "Cafe", lat: 52, lng: 13 }] };
    try {
      await act(async () => {
        expect(await result.current.mutateAsync(payload)).toEqual(response);
      });
      expect(wire).toEqual(payload);
      for (const key of [
        ["savedLists", "u1"],
        ["savedListPlaces", "u1", "0193e4a0-0000-7000-8000-000000000001"],
        ["savedCheck", "u1", "p1"],
      ])
        expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    } finally {
      unmount();
      client.clear();
    }
  });
  it.each(["resume", "abort", "limit"])(
    "keeps a throttled batch pending until it can %s",
    async (outcome) => {
      const input = { target: { name: "Trip" }, places: [{ name: "Cafe", lat: 52, lng: 13 }] };
      const controller = new AbortController();
      let attempts = 0;
      const fetch = vi.fn(async (_url: string, init: RequestInit) => {
        attempts++;
        expect(JSON.parse(String(init.body))).toEqual(input);
        if (outcome === "limit" || attempts === 1)
          return Response.json(
            { error: "Too many requests" },
            { status: 429, headers: { "Retry-After": "6" } },
          );
        return Response.json({
          listId: list().id,
          name: "Trip",
          imported: 1,
          skippedDuplicates: 0,
        });
      });
      vi.stubGlobal("fetch", fetch);
      const waitForRetry = vi.fn(async (seconds: number, signal?: AbortSignal) => {
        expect(seconds).toBe(6);
        expect(signal).toBe(controller.signal);
        if (outcome === "abort") controller.abort();
      });
      const client = createTestQueryClient();
      const { result, unmount } = renderHook(() => useImportPlaces({ waitForRetry }), {
        wrapper: createQueryWrapper(client),
      });
      try {
        await act(async () => {
          const run = result.current.runBatches((send) =>
            send({ ...input, signal: controller.signal }),
          );
          if (outcome === "resume") await expect(run).resolves.toMatchObject({ listId: list().id });
          else if (outcome === "abort")
            await expect(run).rejects.toMatchObject({ code: "aborted" });
          else await expect(run).rejects.toMatchObject({ status: 429 });
        });
        expect(waitForRetry).toHaveBeenCalledTimes(outcome === "limit" ? 10 : 1);
        expect(fetch).toHaveBeenCalledTimes(outcome === "limit" ? 11 : outcome === "abort" ? 1 : 2);
      } finally {
        unmount();
        client.clear();
      }
    },
  );

  it.each(["complete", "failed", "aborted"])(
    "refreshes a batched import only once when %s",
    async (outcome) => {
      const { id } = list();
      const input = { target: { listId: id }, places: [{ name: "Cafe", lat: 52, lng: 13 }] };
      const sent: unknown[] = [];
      let reads = 0;
      respond((url, init) => {
        if (url.pathname.endsWith("/import")) {
          sent.push(JSON.parse(String(init.body)));
          if (sent.length === 2 && outcome === "failed") throw new Error("Offline");
          return { listId: id, name: "Trip", imported: 1, skippedDuplicates: 0 };
        }
        reads++;
        return { places: sent.length ? [place] : [] };
      });
      const client = createTestQueryClient();
      const wrapper = createQueryWrapper(client);
      const opened = renderHook(() => useSavedListPlaces(id), { wrapper });
      const { result, unmount } = renderHook(() => useImportPlaces(), { wrapper });
      try {
        await waitFor(() => expect(opened.result.current.data).toEqual([]));
        const invalidate = vi.spyOn(client, "invalidateQueries");
        await act(async () => {
          const run = result.current.runBatches(async (send) => {
            await send(input);
            expect(invalidate).not.toHaveBeenCalled();
            if (outcome === "aborted") {
              const controller = new AbortController();
              const aborted = send({ ...input, signal: controller.signal });
              controller.abort();
              unmount();
              await expect(aborted).rejects.toMatchObject({ code: "aborted" });
              return;
            }
            await send(input);
            expect(invalidate).not.toHaveBeenCalled();
          });
          if (outcome === "failed") await expect(run).rejects.toThrow("Offline");
          else await run;
        });
        expect(sent).toEqual(outcome === "aborted" ? [input] : [input, input]);
        await waitFor(() => expect(opened.result.current.data).toEqual([place]));
        expect(reads).toBe(2);
        expect(invalidate.mock.calls.map(([filter]) => filter?.queryKey)).toEqual(
          expect.arrayContaining([
            ["savedLists", "u1"],
            ["savedListPlaces", "u1", id],
            ["savedCheck", "u1"],
          ]),
        );
        expect(invalidate).toHaveBeenCalledTimes(3);
      } finally {
        if (outcome !== "aborted") unmount();
        opened.unmount();
        client.clear();
      }
    },
  );

  it("refreshes a list that is closed when places are imported into it", async () => {
    const { id } = list();
    let places: (typeof place)[] = [];
    respond((url) => {
      if (url.pathname.endsWith("/import")) {
        places = [place];
        return { listId: id, name: "Trip", imported: 1, skippedDuplicates: 0 };
      }
      return { places };
    });
    const client = createTestQueryClient();
    const wrapper = createQueryWrapper(client);
    const read = () => client.getQueryData(["savedListPlaces", "u1", id]);
    const opened = renderHook(() => useSavedListPlaces(id), { wrapper });
    await waitFor(() => expect(read()).toEqual([]));
    opened.unmount();
    const { result, unmount } = renderHook(() => useImportPlaces(), { wrapper });
    try {
      await act(async () => {
        await result.current.mutateAsync({
          target: { listId: id },
          places: [{ name: "Cafe", lat: 52, lng: 13 }],
        });
      });
      await waitFor(() => expect(read()).toMatchObject([{ name: "Cafe" }]));
    } finally {
      unmount();
      client.clear();
    }
  });
  it.each(["imported", "old"])("knows whether a reopened list misses a change: %s", async (why) => {
    const { id } = list();
    let read = Promise.resolve({ places: [] as (typeof place)[] });
    let finish!: () => void;
    respond((url) =>
      url.pathname.endsWith("/import")
        ? { listId: id, name: "Trip", imported: 1, skippedDuplicates: 0 }
        : read,
    );
    const client = createTestQueryClient();
    client.setDefaultOptions({ queries: { gcTime: 60_000 } });
    const wrapper = createQueryWrapper(client);
    const open = () =>
      renderHook(
        () => ({ places: useSavedListPlaces(id).data, outdated: useSavedListOutdated(id) }),
        { wrapper },
      );
    const first = open();
    await waitFor(() => expect(first.result.current).toEqual({ places: [], outdated: false }));
    first.unmount();
    read = new Promise((resolve) => (finish = () => resolve({ places: [place] })));
    if (why === "imported") {
      const { result, unmount } = renderHook(() => useImportPlaces(), { wrapper });
      await act(async () => {
        await result.current.mutateAsync({
          target: { listId: id },
          places: [{ name: "Cafe", lat: 52, lng: 13 }],
        });
      });
      unmount();
    } else client.setQueryData(["savedListPlaces", "u1", id], [], { updatedAt: 1 });
    const { result, unmount } = open();
    try {
      expect(result.current).toEqual({ places: [], outdated: why === "imported" });
      expect(client.isFetching()).toBe(1);
      await act(async () => finish());
      await waitFor(() => expect(result.current).toEqual({ places: [place], outdated: false }));
    } finally {
      unmount();
      client.clear();
    }
  });
  it("cannot accept an initial membership response captured before list deletion", async () => {
    let finishRead!: (value: unknown) => void;
    const oldRead = new Promise((resolve) => {
      finishRead = resolve;
    });
    let reads = 0;
    respond(async (_url, init) =>
      init.method === "DELETE" ? { ok: true } : ++reads === 1 ? await oldRead : { listIds: [] },
    );
    const client = createTestQueryClient();
    const { result, unmount } = renderHook(
      () => ({ membership: useIsSaved("p1"), remove: useDeleteList() }),
      { wrapper: createQueryWrapper(client) },
    );
    try {
      await waitFor(() => expect(reads).toBe(1));
      await act(async () => {
        await result.current.remove.mutateAsync("0193e4a0-0000-7000-8000-000000000001");
      });
      await act(async () => {
        finishRead({ listIds: ["0193e4a0-0000-7000-8000-000000000001"] });
        await oldRead;
      });
      await waitFor(() => expect(result.current.membership.data).toEqual([]));
      expect(reads).toBe(2);
    } finally {
      finishRead({ listIds: [] });
      unmount();
      client.clear();
    }
  });

  it("serializes saves of the same place across editors while letting other places save", async () => {
    const notes: string[] = [];
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    respond(async (_url, init) => {
      const { note } = JSON.parse(String(init.body));
      notes.push(note);
      if (note === "First") await pending;
      return { ok: true };
    });
    const client = createTestQueryClient();
    const wrapper = createQueryWrapper(client);
    const editor = renderHook(() => useUpdatePlace(place.id), { wrapper });
    try {
      const first = editor.result.current.mutateAsync({ note: "First" });
      await waitFor(() => expect(notes).toEqual(["First"]));
      editor.unmount();
      const { result, unmount } = renderHook(
        () => ({
          reopened: useUpdatePlace(place.id),
          other: useUpdatePlace("0193e4a0-0000-7000-8000-000000000102"),
        }),
        { wrapper },
      );
      expect(result.current.reopened.noteWrites).toMatchObject([
        { value: "First", status: "pending" },
      ]);
      expect(result.current.other.noteWrites).toEqual([]);
      await act(async () => {
        const last = result.current.reopened.mutateAsync({ note: "Last" });
        await result.current.other.mutateAsync({ note: "Other place" });
        expect(notes).toEqual(["First", "Other place"]);
        release();
        await Promise.all([first, last]);
      });
      expect(notes).toEqual(["First", "Other place", "Last"]);
      unmount();
    } finally {
      release();
      client.clear();
    }
  });

  it.each([400, 500, "offline"] as const)(
    "reconciles an uncertain note save (%s)",
    async (status) => {
      vi.stubGlobal("fetch", async () => {
        if (status === "offline") throw new TypeError("Offline");
        return Response.json({ error: "Failed" }, { status });
      });
      const client = createTestQueryClient();
      client.setDefaultOptions({ queries: { gcTime: 60_000 } });
      const key = ["savedListPlaces", "u1", place.listId];
      client.setQueryData(key, [place]);
      const { result, unmount } = renderHook(() => useUpdatePlace(place.id), {
        wrapper: createQueryWrapper(client),
      });
      try {
        await act(async () => {
          await expect(result.current.mutateAsync({ note: null })).rejects.toThrow();
        });
        await waitFor(() =>
          expect(result.current.noteWrites).toMatchObject([{ value: "", status: "error" }]),
        );
        expect(client.getQueryState(key)?.isInvalidated).toBe(status !== 400);
      } finally {
        unmount();
        client.clear();
      }
    },
  );

  it("treats a known offline rejection as unsent and can discard the failed note", async () => {
    const client = createTestQueryClient();
    const key = ["savedListPlaces", "u1", place.listId];
    // This test seeds the list without mounting a list observer.
    client.setQueryDefaults(key, { gcTime: Infinity });
    client.setQueryData(key, [place]);
    const { result, unmount } = renderHook(() => useUpdatePlace(place.id), {
      wrapper: createQueryWrapper(client),
    });
    onlineManager.setOnline(false);
    try {
      await act(async () => {
        await expect(result.current.mutateAsync({ note: "New" })).rejects.toThrow("connection");
      });
      await waitFor(() => expect(result.current.noteWrites).toHaveLength(1));
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
      act(() => result.current.discardFailedNotes());
      await waitFor(() => expect(result.current.noteWrites).toHaveLength(0));
    } finally {
      onlineManager.setOnline(true);
      unmount();
      client.clear();
    }
  });

  it("releases a queued move when the note request times out", async () => {
    vi.useFakeTimers();
    const sent: unknown[] = [];
    respond((_url, init) => {
      const body = JSON.parse(String(init.body));
      sent.push(body);
      if (body.listId) return { ok: true };
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("Aborted")));
      });
    });
    const client = createTestQueryClient();
    const { result, unmount } = renderHook(() => useUpdatePlace(place.id), {
      wrapper: createQueryWrapper(client),
    });
    try {
      await act(async () => {
        const note = result.current.mutateAsync({ note: "First" });
        const failed = expect(note).rejects.toMatchObject({ code: "timeout" });
        const move = result.current.mutateAsync({ listId: list().id });
        await vi.advanceTimersByTimeAsync(0);
        expect(sent).toEqual([{ note: "First" }]);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(sent).toEqual([{ note: "First" }, { listId: list().id }]);
        await Promise.all([failed, move]);
      });
    } finally {
      unmount();
      client.clear();
      vi.useRealTimers();
    }
  });

  it("shows a confirmed note while refreshing the list without affecting other accounts", async () => {
    respond(() => ({ ok: true }));
    const client = createTestQueryClient();
    const key = ["savedListPlaces", "u1", place.listId];
    const other = ["savedListPlaces", "u2", place.listId];
    client.setQueryDefaults(["savedListPlaces"], { gcTime: Infinity });
    client.setQueryData(key, [place]);
    client.setQueryData(other, [place]);
    const { result, unmount } = renderHook(() => useUpdatePlace(place.id), {
      wrapper: createQueryWrapper(client),
    });
    try {
      await act(async () => {
        await result.current.mutateAsync({ note: "New" });
      });
      expect(client.getQueryData(key)).toEqual([{ ...place, note: "New" }]);
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
      expect(client.getQueryData(other)).toEqual([place]);
      await act(async () => {
        await result.current.mutateAsync({ note: null });
      });
      expect(client.getQueryData(key)).toEqual([place]);
    } finally {
      unmount();
      client.clear();
    }
  });

  it("refreshes the lists and the saved state of places only when a place is moved", async () => {
    respond(() => ({ ok: true }));
    const client = createTestQueryClient();
    // Nothing shows these queries here; keep their data all the same.
    client.setDefaultOptions({ queries: { gcTime: 60_000 } });
    const keys = [
      ["savedListPlaces", "u1", list().id],
      ["savedLists", "u1"],
      ["savedCheck", "u1", "p1"],
    ];
    for (const key of keys) client.setQueryData(key, []);
    const outdated = () => keys.map((key) => client.getQueryState(key)?.isInvalidated);
    const { result, unmount } = renderHook(() => useUpdatePlace(place.id), {
      wrapper: createQueryWrapper(client),
    });
    try {
      await act(async () => {
        await result.current.mutateAsync({ note: "By the window" });
      });
      expect(outdated()).toEqual([true, false, false]);
      await act(async () => {
        await result.current.mutateAsync({ listId: list().id });
      });
      expect(outdated()).toEqual([true, true, true]);
    } finally {
      unmount();
      client.clear();
    }
  });
  it.each([200, 409, 500])(
    "sends what the person saw and refreshes unless it failed: %s",
    async (status) => {
      const sent: unknown[] = [];
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        sent.push(new URL(url).pathname, init.method, JSON.parse(String(init.body)));
        return Response.json(
          status === 200 ? { ok: true } : { error: "changed", code: "SAVED_PLACE_CHANGED" },
          { status },
        );
      });
      const client = createTestQueryClient();
      client.setDefaultOptions({ queries: { gcTime: 60_000 } });
      const keys = [
        ["savedListPlaces", "u1", place.listId],
        ["savedLists", "u1"],
        ["savedCheck", "u1", "p1"],
      ];
      for (const key of keys) client.setQueryData(key, []);
      const { result, unmount } = renderHook(() => useRemovePlace(), {
        wrapper: createQueryWrapper(client),
      });
      try {
        await act(async () => {
          await result.current.mutateAsync({ ...place, note: "By the window" }).catch(() => {});
        });
        expect(sent).toEqual([
          `/api/saved/places/${place.id}/remove`,
          "POST",
          { listId: place.listId, note: "By the window" },
        ]);
        expect(keys.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual(
          keys.map(() => status !== 500),
        );
      } finally {
        unmount();
        client.clear();
      }
    },
  );
  it.each([{ remaining: [] }, { remaining: ["0193e4a0-0000-7000-8000-000000000002"] }])(
    "refreshes membership to $remaining after deleting its list",
    async ({ remaining }) => {
      let deleted = false;
      respond((url, init) => {
        if (init.method === "DELETE") {
          deleted = true;
          return { ok: true };
        }
        if (url.pathname === "/api/saved/lists")
          return {
            lists: (deleted
              ? remaining
              : ["0193e4a0-0000-7000-8000-000000000001", ...remaining]
            ).map((id) => list(id)),
          };
        if (url.pathname === "/api/saved/check")
          return {
            listIds: deleted ? remaining : ["0193e4a0-0000-7000-8000-000000000001", ...remaining],
          };
        throw new Error("Unexpected saved request");
      });
      const client = createTestQueryClient();
      client.setQueryDefaults(["savedListPlaces", "u1"], { gcTime: Infinity });
      client.setQueryData(
        ["savedListPlaces", "u1", "0193e4a0-0000-7000-8000-000000000001"],
        [{ id: "deleted-place" }],
      );
      client.setQueryData(
        ["savedListPlaces", "u1", "0193e4a0-0000-7000-8000-000000000002"],
        [{ id: "retained-place" }],
      );
      const { result, unmount } = renderHook(
        () => ({ lists: useSavedLists(), membership: useIsSaved("p1"), remove: useDeleteList() }),
        { wrapper: createQueryWrapper(client) },
      );
      try {
        await waitFor(() =>
          expect(result.current.membership.data).toEqual([
            "0193e4a0-0000-7000-8000-000000000001",
            ...remaining,
          ]),
        );
        await act(async () => {
          await result.current.remove.mutateAsync("0193e4a0-0000-7000-8000-000000000001");
        });
        await waitFor(() =>
          expect(result.current.lists.data).toEqual(remaining.map((id) => list(id))),
        );
        await waitFor(() => expect(result.current.membership.data).toEqual(remaining));
        expect(
          client.getQueryData(["savedListPlaces", "u1", "0193e4a0-0000-7000-8000-000000000001"]),
        ).toBeUndefined();
        expect(
          client.getQueryData(["savedListPlaces", "u1", "0193e4a0-0000-7000-8000-000000000002"]),
        ).toEqual([{ id: "retained-place" }]);
      } finally {
        unmount();
        client.clear();
      }
    },
  );
  it("fetches nothing for a signed-out visitor", () => {
    session.value = null;
    const fetch = respond(() => {
      throw new Error("Unexpected acquisition");
    });
    const wrapper = createQueryWrapper();
    const hooks = [
      renderHook(() => useSavedLists(), { wrapper }),
      renderHook(() => useLabeledPlaces(), { wrapper }),
      renderHook(() => useSavedListPlaces("0193e4a0-0000-7000-8000-000000000001"), { wrapper }),
      renderHook(() => useIsSaved("p1"), { wrapper }),
    ];
    try {
      for (const { result } of hooks) expect(result.current.fetchStatus).toBe("idle");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      for (const hook of hooks) hook.unmount();
    }
  });
  it("reads validated lists, labels, places and membership through generated paths", async () => {
    const label = {
      id: "0193e4a0-0000-7000-8000-000000000201",
      label: "home",
      name: "Home",
      icon: null,
      address: null,
      lat: 52,
      lng: 13,
      placeId: null,
    };
    respond((url) => {
      if (url.pathname === "/api/saved/lists") return { lists: [list()] };
      if (url.pathname === "/api/saved/labels") return { labels: [label] };
      if (url.pathname.endsWith("/places")) {
        expect(url.pathname).toBe("/api/saved/lists/l%2F1/places");
        return { places: [place] };
      }
      expect(url.searchParams.get("placeId")).toBe("osm:node:1");
      return {
        listIds: ["0193e4a0-0000-7000-8000-000000000001", "0193e4a0-0000-7000-8000-000000000002"],
      };
    });
    const client = createTestQueryClient();
    const wrapper = createQueryWrapper(client);
    const { result, unmount } = renderHook(
      () => ({
        lists: useSavedLists(),
        labels: useLabeledPlaces(),
        places: useSavedListPlaces("l/1"),
        saved: useIsSaved("osm:node:1"),
      }),
      { wrapper },
    );
    try {
      await waitFor(() =>
        expect(
          result.current.saved.isSuccess &&
            result.current.places.isSuccess &&
            result.current.labels.isSuccess &&
            result.current.lists.isSuccess,
        ).toBe(true),
      );
      expect(result.current.lists.data).toEqual([list()]);
      expect(result.current.labels.data).toEqual([label]);
      expect(result.current.places.data).toEqual([place]);
      expect(result.current.saved.data).toEqual([
        "0193e4a0-0000-7000-8000-000000000001",
        "0193e4a0-0000-7000-8000-000000000002",
      ]);
    } finally {
      unmount();
      client.clear();
    }
  });
  it("leaves missing list/place identities disabled", () => {
    const fetch = respond(() => {
      throw new Error("Unexpected acquisition");
    });
    const wrapper = createQueryWrapper();
    const places = renderHook(() => useSavedListPlaces(null), { wrapper });
    const saved = renderHook(() => useIsSaved(null), { wrapper });
    try {
      expect(places.result.current.fetchStatus).toBe("idle");
      expect(saved.result.current.fetchStatus).toBe("idle");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      places.unmount();
      saved.unmount();
    }
  });
  it("rejects malformed saved HTTP successes before query-cache publication", async () => {
    respond(() => ({ lists: [{ id: "0193e4a0-0000-7000-8000-000000000001" }] }));
    const client = createTestQueryClient();
    const { result, unmount } = renderHook(() => useSavedLists(), {
      wrapper: createQueryWrapper(client),
    });
    try {
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(client.getQueryData(["savedLists", "u1"])).toBeUndefined();
    } finally {
      unmount();
      client.clear();
    }
  });
});

it("rejects offline imports without replay on reconnect", async () => {
  const fetch = respond(() => ({}));
  const client = createTestQueryClient();
  const { result, unmount } = renderHook(() => useImportPlaces(), {
    wrapper: createQueryWrapper(client),
  });
  onlineManager.setOnline(false);
  try {
    act(() =>
      result.current.mutate({
        target: { name: "Private" },
        places: [{ name: "Home", lat: 52, lng: 13 }],
      }),
    );
    await waitFor(() => expect(result.current.isError).toBe(true));
    onlineManager.setOnline(true);
    await client.resumePausedMutations();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    unmount();
    client.clear();
    onlineManager.setOnline(true);
  }
});
