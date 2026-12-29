import "fake-indexeddb/auto";
import { STORAGE_KEYS } from "@openmapx/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPrivateDeviceData } from "@/lib/accountDeletionCleanup";
import { setOfflineSavedPlacesEnabled } from "@/lib/offlineSavedPlaces";
import { clearSignOutWebStorage } from "@/lib/signOutStorage";

const storage = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/idbStore", () => ({
  idbGet: storage.get,
  idbSet: storage.set,
  idbDelete: storage.remove,
}));
type SessionState = { data: unknown; isPending: boolean; error: unknown };
const signedInU1 = (): SessionState => ({
  data: { user: { id: "u1" }, session: { id: "s1" } },
  isPending: false,
  error: null,
});
const auth = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../../../../../packages/core/src/auth/useSession", () => ({
  useSession: () => auth.current,
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSession: () => auth.current,
}));
const { SAVED_PLACES_MIRROR_KEY, SavedPlacesMirror } = await import("./SavedPlacesMirror");
const { MangroveSignerSessionGuard } = await import("@/providers/MangroveSignerSessionGuard");
const { SessionAuthorityBoundary } = await import("@/providers/SessionAuthorityBoundary");

const signedOut = (): SessionState => ({ data: null, isPending: false, error: null });
const signedIn = (userId: string, sessionId: string): SessionState => ({
  data: { user: { id: userId }, session: { id: sessionId } },
  isPending: false,
  error: null,
});
const u1Mirror = () => ({
  version: 1,
  userId: "u1",
  lists: [{ id: "u1-list" }],
  labels: [{ id: "u1-home", label: "home" }],
  listPlaces: { "u1-list": [{ id: "u1-place" }] },
});
async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}
function tree(client: QueryClient) {
  return (
    <QueryClientProvider client={client}>
      <MangroveSignerSessionGuard />
      <SessionAuthorityBoundary>
        <SavedPlacesMirror />
      </SessionAuthorityBoundary>
    </QueryClientProvider>
  );
}
function expectNoSavedData(client: QueryClient) {
  expect(client.getQueryData(["savedLists", "u1"])).toBeUndefined();
  expect(client.getQueryData(["labeledPlaces", "u1"])).toBeUndefined();
  expect(client.getQueryData(["savedListPlaces", "u1", "u1-list"])).toBeUndefined();
}

beforeEach(() => {
  auth.current = signedInU1();
  localStorage.clear();
  localStorage.setItem("openmapx:saved:offline-enabled", "true");
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("saved-list mirror cleanup", () => {
  it("can start and stop offline storage while viewing saved places", async () => {
    vi.useFakeTimers();
    storage.get.mockResolvedValue(undefined);
    setOfflineSavedPlacesEnabled(false);
    const client = new QueryClient();
    const view = render(tree(client));
    client.setQueryData(["savedLists", "u1"], u1Mirror().lists);
    client.setQueryData(["labeledPlaces", "u1"], u1Mirror().labels);
    client.setQueryData(["savedListPlaces", "u1", "u1-list"], u1Mirror().listPlaces["u1-list"]);
    act(() => setOfflineSavedPlacesEnabled(true));
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(storage.set).toHaveBeenCalledWith(
      SAVED_PLACES_MIRROR_KEY,
      u1Mirror(),
      expect.any(Function),
    );
    const current = storage.set.mock.calls[0]?.[2];
    storage.remove.mockClear();
    act(() => setOfflineSavedPlacesEnabled(false));
    expect(current()).toBe(false);
    expect(storage.remove).toHaveBeenCalledWith(SAVED_PLACES_MIRROR_KEY);
    expect(localStorage.getItem(STORAGE_KEYS.savedMirrorGeneration.key)).toBeNull();
    expect(client.getQueryData(["labeledPlaces", "u1"])).toEqual(u1Mirror().labels);
    view.unmount();
    client.clear();
  });

  it("hides already displayed offline labels when offline storage is switched off", async () => {
    const { useLabeledPlaces } = await import("@openmapx/core");
    auth.current = { data: null, isPending: true, error: null };
    storage.get.mockResolvedValue(u1Mirror());
    const client = new QueryClient();
    function Labels() {
      const { data } = useLabeledPlaces();
      return <span>{data?.[0]?.id}</span>;
    }
    const view = render(
      <QueryClientProvider client={client}>
        <SessionAuthorityBoundary>
          <SavedPlacesMirror />
          <Labels />
        </SessionAuthorityBoundary>
      </QueryClientProvider>,
    );
    await view.findByText("u1-home");
    act(() => setOfflineSavedPlacesEnabled(false));
    await waitFor(() => expect(view.queryByText("u1-home")).toBeNull());
    view.unmount();
    client.clear();
  });

  it("drops private cached results after account deletion even with offline storage off", () => {
    setOfflineSavedPlacesEnabled(false);
    const client = new QueryClient();
    const view = render(tree(client));
    client.setQueryData(["labeledPlaces", "u1"], u1Mirror().labels);
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: null })));
    expectNoSavedData(client);
    view.unmount();
    client.clear();
  });

  it.each([null, "false", "invalid"])(
    "removes old copies and never mirrors without opt-in (%s)",
    async (choice) => {
      vi.useFakeTimers();
      if (choice) localStorage.setItem("openmapx:saved:offline-enabled", choice);
      else localStorage.removeItem("openmapx:saved:offline-enabled");
      localStorage.setItem(STORAGE_KEYS.savedMirrorGeneration.key, "old-writer");
      storage.get.mockResolvedValue(u1Mirror());
      const client = new QueryClient();
      const view = render(tree(client));
      await flush();
      expectNoSavedData(client);
      expect(localStorage.getItem(STORAGE_KEYS.savedMirrorGeneration.key)).toBeNull();
      expect(storage.remove).toHaveBeenCalledWith(SAVED_PLACES_MIRROR_KEY);
      await act(async () => {
        client.setQueryData(["savedLists", "u1"], [{ id: "l1" }]);
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(storage.set).not.toHaveBeenCalled();
      expect(client.getQueryData(["savedLists", "u1"])).toEqual([{ id: "l1" }]);
      auth.current = signedOut();
      view.rerender(tree(client));
      await flush();
      expectNoSavedData(client);
      view.unmount();
      client.clear();
    },
  );

  it("stops a pending save in another tab as soon as sign-out succeeds", async () => {
    vi.useFakeTimers();
    storage.get.mockResolvedValue(u1Mirror());
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    expect(client.getQueryData(["savedLists", "u1"])).toEqual(u1Mirror().lists);

    // A suspended tab can resume its timer before the storage event arrives.
    clearSignOutWebStorage();
    await vi.advanceTimersByTimeAsync(1000);
    expect(storage.set).not.toHaveBeenCalled();
    expect(localStorage.getItem(STORAGE_KEYS.offlineSavedPlaces.key)).toBe("true");
    view.unmount();
    client.clear();
  });

  it("revokes a delayed IndexedDB write after a confirmed session expiry in another tab", async () => {
    vi.useFakeTimers();
    storage.get.mockResolvedValue(u1Mirror());
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    const current = storage.set.mock.calls[0]?.[2];
    expect(current()).toBe(true);

    auth.current = { data: null, isPending: false, error: { status: 401 } };
    const otherClient = new QueryClient();
    const otherTab = render(tree(otherClient));
    await flush();
    expect(storage.remove).toHaveBeenCalledWith(SAVED_PLACES_MIRROR_KEY);
    expect(current()).toBe(false);
    otherTab.unmount();
    view.unmount();
    otherClient.clear();
    client.clear();
  });

  it("hides the offline copy when another tab signs out during a session check", async () => {
    auth.current = { data: null, isPending: true, error: null };
    storage.get.mockResolvedValue(u1Mirror());
    const key = STORAGE_KEYS.savedMirrorGeneration.key;
    localStorage.setItem(key, "old-writer");
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    expect(client.getQueryData(["labeledPlaces", false])).toEqual(u1Mirror().labels);

    localStorage.removeItem(key);
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key, oldValue: "old-writer" }));
    });
    expect(client.getQueryData(["labeledPlaces", false])).toBeUndefined();
    view.unmount();
    client.clear();
  });

  it("cancels writes and retains live queries when a different tab turns offline copies off", async () => {
    vi.useFakeTimers();
    storage.get.mockResolvedValue(u1Mirror());
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    localStorage.removeItem("openmapx:saved:offline-enabled");
    await vi.advanceTimersByTimeAsync(1000);
    expect(storage.set).not.toHaveBeenCalled();
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "openmapx:saved:offline-enabled" }));
    });
    expect(storage.remove).toHaveBeenCalledWith(SAVED_PLACES_MIRROR_KEY);
    expect(client.getQueryData(["savedLists", "u1"])).toEqual(u1Mirror().lists);
    view.unmount();
    client.clear();
  });

  it("ignores an offline read that resolves after another tab disables the copy", async () => {
    auth.current = { data: null, isPending: true, error: null };
    const read = Promise.withResolvers<unknown>();
    storage.get.mockReturnValue(read.promise);
    const client = new QueryClient();
    const view = render(tree(client));
    localStorage.removeItem("openmapx:saved:offline-enabled");
    read.resolve(u1Mirror());
    await flush();
    expect(client.getQueryData(["labeledPlaces", false])).toBeUndefined();
    view.unmount();
    client.clear();
  });

  it.each([false, true])(
    "retains new-list places before refreshed metadata (during hydration: %s)",
    async (duringHydration) => {
      vi.useFakeTimers();
      const stored = {
        version: 1,
        userId: "u1",
        lists: [{ id: "l1" }],
        listPlaces: { l1: [{ id: "p1" }] },
      };
      let finishRead!: (value: unknown) => void;
      if (duringHydration)
        storage.get.mockImplementation(
          () =>
            new Promise((resolve) => {
              finishRead = resolve;
            }),
        );
      else storage.get.mockResolvedValue(stored);
      const client = new QueryClient();
      client.setQueryData(["savedLists", "u1"], stored.lists);
      const view = render(
        <QueryClientProvider client={client}>
          <SavedPlacesMirror />
        </QueryClientProvider>,
      );
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        client.setQueryData(["savedListPlaces", "u1", "l2"], [{ id: "new-p2" }]);
        await client.invalidateQueries({ queryKey: ["savedLists", "u1"] });
        if (duringHydration) {
          finishRead(stored);
          await Promise.resolve();
        }
        client.setQueryData(["savedLists", "u1"], [{ id: "l1" }, { id: "l2" }]);
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(storage.set).toHaveBeenCalledWith(
        SAVED_PLACES_MIRROR_KEY,
        expect.objectContaining({ listPlaces: { l1: [{ id: "p1" }], l2: [{ id: "new-p2" }] } }),
        expect.any(Function),
      );
      view.unmount();
      client.clear();
    },
  );

  it.each([false, true])(
    "prefers current cache to a delayed stored snapshot (update during hydration: %s)",
    async (duringHydration) => {
      vi.useFakeTimers();
      let finishRead!: (value: unknown) => void;
      storage.get.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishRead = resolve;
          }),
      );
      const client = new QueryClient();
      const publishCurrent = () => {
        client.setQueryData(["savedLists", "u1"], [{ id: "l2" }]);
        client.setQueryData(["savedListPlaces", "u1", "l2"], [{ id: "fresh-p2" }]);
        client.setQueryData(["labeledPlaces", "u1"], [{ id: "fresh-label" }]);
      };
      if (!duringHydration) publishCurrent();
      const view = render(
        <QueryClientProvider client={client}>
          <SavedPlacesMirror />
        </QueryClientProvider>,
      );
      if (duringHydration) act(publishCurrent);
      await act(async () => {
        finishRead({
          version: 1,
          userId: "u1",
          lists: [{ id: "l1" }, { id: "l2" }],
          labels: [{ id: "old-label" }],
          listPlaces: { l1: [{ id: "deleted-p1" }], l2: [{ id: "old-p2" }] },
        });
        await Promise.resolve();
      });
      expect(client.getQueryData(["savedListPlaces", "u1", "l1"])).toBeUndefined();
      expect(client.getQueryData(["savedListPlaces", "u1", "l2"])).toEqual([{ id: "fresh-p2" }]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(storage.set).toHaveBeenCalledWith(
        SAVED_PLACES_MIRROR_KEY,
        expect.objectContaining({
          lists: [{ id: "l2" }],
          labels: [{ id: "fresh-label" }],
          listPlaces: { l2: [{ id: "fresh-p2" }] },
        }),
        expect.any(Function),
      );
      view.unmount();
      client.clear();
    },
  );

  it("retains offline places when a still-existing list's query is evicted", async () => {
    vi.useFakeTimers();
    storage.get.mockResolvedValue({
      version: 1,
      userId: "u1",
      lists: [{ id: "l1" }],
      listPlaces: { l1: [{ id: "p1" }] },
    });
    const client = new QueryClient();
    const view = render(
      <QueryClientProvider client={client}>
        <SavedPlacesMirror />
      </QueryClientProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      client.removeQueries({ queryKey: ["savedListPlaces", "u1", "l1"], exact: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(storage.set).toHaveBeenCalledWith(
      SAVED_PLACES_MIRROR_KEY,
      expect.objectContaining({ lists: [{ id: "l1" }], listPlaces: { l1: [{ id: "p1" }] } }),
      expect.any(Function),
    );
    view.unmount();
    client.clear();
  });

  it("drops deleted-list places from the mirror while retaining another list and ignoring late results", async () => {
    vi.useFakeTimers();
    storage.get.mockResolvedValue({
      version: 1,
      userId: "u1",
      lists: [{ id: "l1" }, { id: "l2" }],
      listPlaces: { l1: [{ id: "p1" }], l2: [{ id: "p2" }] },
    });
    const client = new QueryClient();
    const view = render(
      <QueryClientProvider client={client}>
        <SavedPlacesMirror />
      </QueryClientProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(client.getQueryData(["savedListPlaces", "u1", "l2"])).toEqual([{ id: "p2" }]);
    act(() => {
      client.setQueryData(["savedLists", "u1"], [{ id: "l2" }]);
      client.removeQueries({ queryKey: ["savedListPlaces", "u1", "l1"], exact: true });
      // An old query finishing after the list refresh cannot revive its mirror.
      client.setQueryData(["savedListPlaces", "u1", "l1"], [{ id: "late-p1" }]);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(storage.set).toHaveBeenCalledWith(
      SAVED_PLACES_MIRROR_KEY,
      expect.objectContaining({ lists: [{ id: "l2" }], listPlaces: { l2: [{ id: "p2" }] } }),
      expect.any(Function),
    );
    view.unmount();
    client.clear();
  });
});

it("hydrates and persists exact saved/label field receipts including authoritative empty", async () => {
  vi.useFakeTimers();
  const fields = {
    name: [{ sourceId: "old", name: "Original publisher", attributionText: "Original terms" }],
    address: [],
    lat: [],
    lng: [],
  };
  const saved = { id: "saved-1", fieldContributors: fields };
  const label = { id: "label-1", fieldContributors: fields };
  storage.get.mockResolvedValue({
    version: 1,
    userId: "u1",
    lists: [{ id: "l1" }],
    labels: [label],
    listPlaces: { l1: [saved] },
  });
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <SavedPlacesMirror />
    </QueryClientProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(client.getQueryData(["savedListPlaces", "u1", "l1"])).toEqual([saved]);
  expect(client.getQueryData(["labeledPlaces", "u1"])).toEqual([label]);
  await act(async () => {
    client.setQueryData(["savedListPlaces", "u1", "l1"], [{ ...saved, note: "My note" }]);
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(storage.set).toHaveBeenCalledWith(
    SAVED_PLACES_MIRROR_KEY,
    expect.objectContaining({
      listPlaces: { l1: [{ ...saved, note: "My note" }] },
      labels: [label],
    }),
    expect.any(Function),
  );
  view.unmount();
  client.clear();
});

describe("saved-data ownership across sessions", () => {
  async function rerender(view: ReturnType<typeof render>, client: QueryClient) {
    act(() => view.rerender(tree(client)));
    await flush();
  }

  it("does not revoke a new writer when a signed-out tab observes the preference change", async () => {
    vi.useFakeTimers();
    setOfflineSavedPlacesEnabled(false);
    auth.current = signedOut();
    const stale = new QueryClient();
    const oldTab = render(tree(stale));
    await flush();
    auth.current = signedInU1();
    const writer = new QueryClient();
    const newTab = render(tree(writer));
    await flush();
    storage.remove.mockClear();
    act(() => setOfflineSavedPlacesEnabled(true));
    await flush();
    expect(storage.remove).not.toHaveBeenCalled();
    writer.setQueryData(["labeledPlaces", "u1"], [{ id: "latest" }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(storage.set).toHaveBeenCalledWith(
      SAVED_PLACES_MIRROR_KEY,
      expect.objectContaining({ labels: [{ id: "latest" }] }),
      expect.any(Function),
    );
    newTab.unmount();
    oldTab.unmount();
    writer.clear();
    stale.clear();
  });

  it("keeps another tab syncing through a failed lookup, sign-in and same-user reauthentication", async () => {
    vi.useFakeTimers();
    storage.get.mockResolvedValue(u1Mirror());
    const writer = new QueryClient();
    const otherTab = render(tree(writer));
    await flush();
    const client = new QueryClient();
    auth.current = { data: null, isPending: false, error: { status: 503 } };
    const view = render(tree(client));
    await flush();
    expect(client.getQueryData(["labeledPlaces", false])).toEqual(u1Mirror().labels);
    auth.current = signedInU1();
    await rerender(view, client);
    sessionStorage.setItem(STORAGE_KEYS.mangroveSignerSession.key, "old signer");
    auth.current = signedIn("u1", "s2");
    await rerender(view, client);
    expect(sessionStorage.getItem(STORAGE_KEYS.mangroveSignerSession.key)).toBeNull();
    writer.setQueryData(["labeledPlaces", "u1"], [{ id: "latest" }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(storage.set).toHaveBeenCalledWith(
      SAVED_PLACES_MIRROR_KEY,
      expect.objectContaining({ labels: [{ id: "latest" }] }),
      expect.any(Function),
    );
    otherTab.unmount();
    view.unmount();
    writer.clear();
    client.clear();
  });

  it("a new account revokes a suspended writer even before the storage event arrives", async () => {
    vi.useFakeTimers();
    storage.get.mockResolvedValue(u1Mirror());
    const writer = new QueryClient();
    const otherTab = render(tree(writer));
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    const current = storage.set.mock.calls[0]?.[2];
    expect(current()).toBe(true);

    auth.current = signedIn("u2", "s2");
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    expect(current()).toBe(false);
    client.setQueryData(["labeledPlaces", "u2"], [{ id: "new" }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(storage.set).toHaveBeenLastCalledWith(
      SAVED_PLACES_MIRROR_KEY,
      expect.objectContaining({ userId: "u2", labels: [{ id: "new" }] }),
      expect.any(Function),
    );
    otherTab.unmount();
    view.unmount();
    writer.clear();
    client.clear();
  });

  it("keeps syncing if two tabs create a token for the same owner at once", async () => {
    vi.useFakeTimers();
    storage.get.mockResolvedValue(undefined);
    const key = STORAGE_KEYS.savedMirrorGeneration.key;
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    const oldValue = localStorage.getItem(key);
    // Both tabs read an empty slot before either one's write became visible.
    localStorage.removeItem(key);
    const second = new QueryClient();
    const otherTab = render(tree(second));
    await flush();
    const newValue = localStorage.getItem(key);
    expect(newValue).not.toBe(oldValue);
    client.setQueryData(["labeledPlaces", "u1"], [{ id: "latest" }]);
    window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(storage.set).toHaveBeenCalledWith(
      SAVED_PLACES_MIRROR_KEY,
      expect.objectContaining({ labels: [{ id: "latest" }] }),
      expect.any(Function),
    );
    otherTab.unmount();
    view.unmount();
    second.clear();
    client.clear();
  });

  it("a sign-out remount drops the mirror instead of re-seeding it", async () => {
    auth.current = signedIn("u1", "s1");
    storage.get.mockResolvedValue(u1Mirror());
    const client = new QueryClient();
    client.setQueryData(["labeledPlaces", "u1"], u1Mirror().labels);
    client.setQueryData(["savedLists", "u1"], u1Mirror().lists);
    const view = render(tree(client));
    await flush();
    window.history.replaceState(null, "", "/?panel=place&placeName=Home");
    auth.current = signedOut();
    await rerender(view, client);
    expect(window.location.search).toBe("");
    expectNoSavedData(client);
    expect(storage.remove).toHaveBeenCalledWith(SAVED_PLACES_MIRROR_KEY);
    view.unmount();
    client.clear();
  });

  it("drops a stored mirror of another record version without seeding it", async () => {
    storage.get.mockResolvedValue({ ...u1Mirror(), version: 2 });
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    expectNoSavedData(client);
    expect(storage.remove).toHaveBeenCalledWith(SAVED_PLACES_MIRROR_KEY);
    view.unmount();
    client.clear();
  });

  it("writes the mirror with its record version", async () => {
    vi.useFakeTimers();
    storage.get.mockResolvedValue(undefined);
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    await act(async () => {
      client.setQueryData(["savedLists", "u1"], [{ id: "l1" }]);
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(storage.set).toHaveBeenCalledWith(
      SAVED_PLACES_MIRROR_KEY,
      expect.objectContaining({ version: 1, userId: "u1", lists: [{ id: "l1" }] }),
      expect.any(Function),
    );
    view.unmount();
    client.clear();
    vi.useRealTimers();
  });

  it("a confirmed signed-out start never seeds a stored mirror", async () => {
    auth.current = signedOut();
    storage.get.mockResolvedValue(u1Mirror());
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    expectNoSavedData(client);
    expect(storage.remove).toHaveBeenCalledWith(SAVED_PLACES_MIRROR_KEY);
    view.unmount();
    client.clear();
  });

  it("a 401 session answer counts as signed out", async () => {
    auth.current = { data: null, isPending: false, error: { status: 401 } };
    storage.get.mockResolvedValue(u1Mirror());
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    expectNoSavedData(client);
    expect(storage.remove).toHaveBeenCalledWith(SAVED_PLACES_MIRROR_KEY);
    view.unmount();
    client.clear();
  });

  it("a pending lookup that resolves to signed out clears what it seeded", async () => {
    auth.current = { data: null, isPending: true, error: null };
    storage.get.mockResolvedValue(u1Mirror());
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    // A pending lookup is unknown, so the offline copy is shown meanwhile.
    expect(client.getQueryData(["labeledPlaces", false])).toEqual(u1Mirror().labels);
    window.history.replaceState(null, "", "/?panel=place&placeName=Home");
    auth.current = signedOut();
    await rerender(view, client);
    expect(window.location.search).toBe("");
    expectNoSavedData(client);
    expect(storage.remove).toHaveBeenCalledWith(SAVED_PLACES_MIRROR_KEY);
    view.unmount();
    client.clear();
  });

  it.each([
    ["after a sign-out", true],
    ["on a direct account switch", false],
  ])(
    "the next user never sees the previous user's saved data (%s)",
    async (_case, signOutFirst) => {
      auth.current = signedIn("u1", "s1");
      storage.get.mockResolvedValue(u1Mirror());
      const client = new QueryClient();
      client.setQueryData(["labeledPlaces", "u1"], u1Mirror().labels);
      client.setQueryData(["savedLists", "u1"], u1Mirror().lists);
      const view = render(tree(client));
      await flush();
      if (signOutFirst) {
        auth.current = signedOut();
        await rerender(view, client);
      }
      let finishRead!: (value: unknown) => void;
      storage.get.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishRead = resolve;
          }),
      );
      auth.current = signedIn("u2", "s2");
      await rerender(view, client);
      expectNoSavedData(client);
      await act(async () => {
        finishRead(u1Mirror());
        await Promise.resolve();
      });
      await flush();
      expectNoSavedData(client);
      expect(storage.remove).toHaveBeenCalledWith(SAVED_PLACES_MIRROR_KEY);
      view.unmount();
      client.clear();
    },
  );

  it.each([true, false])("does not seed an unowned mirror (pending %s)", async (pending) => {
    auth.current = pending ? { data: null, isPending: true, error: null } : signedIn("u2", "s2");
    storage.get.mockResolvedValue({ ...u1Mirror(), userId: undefined });
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    expect(client.getQueryData(["labeledPlaces", pending ? false : "u2"])).toBeUndefined();
    expect(storage.remove).toHaveBeenCalledWith(SAVED_PLACES_MIRROR_KEY);
    view.unmount();
    client.clear();
  });

  it("an offline start still shows the remembered user's saved places", async () => {
    auth.current = { data: null, isPending: false, error: new TypeError("Failed to fetch") };
    storage.get.mockResolvedValue(u1Mirror());
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    expect(client.getQueryData(["labeledPlaces", false])).toEqual(u1Mirror().labels);
    expect(client.getQueryData(["savedLists", false])).toEqual(u1Mirror().lists);
    expect(storage.remove).not.toHaveBeenCalled();
    view.unmount();
    client.clear();
  });

  it("a server error without a session answer keeps the offline copy", async () => {
    auth.current = { data: null, isPending: false, error: { status: 503 } };
    storage.get.mockResolvedValue(u1Mirror());
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    expect(client.getQueryData(["labeledPlaces", false])).toEqual(u1Mirror().labels);
    expect(client.getQueryData(["savedLists", false])).toEqual(u1Mirror().lists);
    expect(storage.remove).not.toHaveBeenCalled();
    view.unmount();
    client.clear();
  });

  it("the same user signed in again still gets the mirror", async () => {
    auth.current = signedIn("u1", "s1");
    storage.get.mockResolvedValue(u1Mirror());
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    expect(client.getQueryData(["labeledPlaces", "u1"])).toEqual(u1Mirror().labels);
    expect(client.getQueryData(["savedLists", "u1"])).toEqual(u1Mirror().lists);
    expect(client.getQueryData(["savedListPlaces", "u1", "u1-list"])).toEqual(
      u1Mirror().listPlaces["u1-list"],
    );
    expect(storage.remove).not.toHaveBeenCalled();
    view.unmount();
    client.clear();
  });
});

it.each([true, false])(
  "isolates the mounted label observer on account change (pending %s)",
  async (pending) => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>(() => {}));
    const { useLabeledPlaces } = await import("@openmapx/core");
    auth.current = pending ? { data: null, isPending: true } : signedInU1();
    storage.get.mockResolvedValue(u1Mirror());
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const seen: unknown[] = [];
    function Labels() {
      const { data } = useLabeledPlaces();
      seen.push(data);
      return <span>{data?.[0]?.id}</span>;
    }
    const app = () => (
      <QueryClientProvider client={client}>
        <SessionAuthorityBoundary>
          <SavedPlacesMirror />
          <Labels />
        </SessionAuthorityBoundary>
      </QueryClientProvider>
    );
    const view = render(app());
    await view.findByText("u1-home");
    seen.length = 0;
    auth.current = signedIn("u2", "s2");
    view.rerender(app());
    await flush();
    expect(seen).not.toContainEqual(u1Mirror().labels);
    view.unmount();
    client.clear();
  },
);

it.each(["before event", "after event", "during write"])(
  "prevents a second tab restoring deleted labels %s",
  async (timing) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    storage.get.mockResolvedValue(u1Mirror());
    const client = new QueryClient();
    const view = render(tree(client));
    await flush();
    if (timing === "during write") await vi.advanceTimersByTimeAsync(1000);
    // Account deletion clears local storage in the other tab.
    await clearPrivateDeviceData({
      queryClient: new QueryClient(),
      clearIdb: async () => {},
      clearOfflinePackages: async () => {},
      clearExtensionDatabases: async () => {},
    });
    if (timing === "after event") window.dispatchEvent(new StorageEvent("storage", { key: null }));
    await vi.advanceTimersByTimeAsync(1000);
    if (timing === "during write") {
      const current = storage.set.mock.calls[0]?.[2];
      expect(current?.()).toBe(false);
    } else expect(storage.set).not.toHaveBeenCalled();
    view.unmount();
    client.clear();
  },
);
