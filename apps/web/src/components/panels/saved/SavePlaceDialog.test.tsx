import { createPlace, type SavedList, type SavedPlace, savedRowKey } from "@openmapx/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, nth, render, screen, userEvent, waitFor } from "@/test";

const session = vi.hoisted(() => ({ pending: false }));
vi.mock("../../../../../../packages/core/src/auth/useSession", () => ({
  useSession: () => (session.pending ? { isPending: true } : { data: { user: { id: "u1" } } }),
}));
vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

import { SavePlaceDialog } from "./SavePlaceDialog";

const place = createPlace({
  primaryScheme: "osm",
  ids: { osm: "node/1" },
  name: "Place",
  address: "",
  coordinates: [8, 50],
});
const row = {
  id: "0193e4a0-0000-7000-8000-000000000101",
  listId: "0193e4a0-0000-7000-8000-000000000001",
  name: "Place",
  placeId: place.id,
  lat: 50,
  lng: 8,
  address: null,
  note: null,
  sortOrder: 0,
  createdAt: "2026-10-03T00:00:00Z",
} as SavedPlace;
const OTHER_LIST = "0193e4a0-0000-7000-8000-000000000003";
const clients: QueryClient[] = [];
// The dialog keeps reconciling membership after a test's last assertion and
// refetches as it does. Unmount it and drop its queries while the fetch mock is
// still in place, so no late request reaches the real fetch.
afterEach(() => {
  session.pending = false;
  cleanup();
  clients.splice(0).forEach((c) => {
    c.clear();
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function setup(initial = false, savedPlace = place) {
  const rows: SavedPlace[] = initial ? [row] : [];
  const lists: SavedList[] = [
    {
      id: "0193e4a0-0000-7000-8000-000000000001",
      name: "Trip",
      icon: null,
      isPrivate: true,
      sortOrder: 0,
      placeCount: 0,
      createdAt: "2026-10-03T00:00:00Z",
      updatedAt: "2026-10-03T00:00:00Z",
    },
  ];
  let finishCreate: () => void = () => {};
  let rejectCreate: (error: Error) => void = () => {};
  let rejectPost: (error: Error) => void = () => {};
  let finishPost: () => void = () => {};
  let finishDelete: () => void = () => {};
  const post = vi.fn((url: unknown, data: unknown): Promise<unknown> => {
    if (url === "/api/saved/lists")
      return new Promise((resolve, reject) => {
        rejectCreate = reject;
        finishCreate = () => {
          const list = {
            id: "0193e4a0-0000-7000-8000-000000000002",
            name: (data as { name: string }).name,
            icon: null,
            isPrivate: true,
            sortOrder: 0,
            placeCount: 0,
            createdAt: "2026-10-03T00:00:00Z",
            updatedAt: "2026-10-03T00:00:00Z",
          } satisfies SavedList;
          lists.push(list);
          resolve(list);
        };
      });
    return new Promise((resolve, reject) => {
      rejectPost = reject;
      finishPost = () => {
        const saved = {
          ...row,
          ...(data as object),
          listId: String(url).split("/").at(-2),
          id: "0193e4a0-0000-7000-8000-000000000101",
        } as SavedPlace;
        if (!rows.some((existing) => existing.id === saved.id)) rows.push(saved);
        resolve(saved);
      };
    });
  });
  const remove = vi.fn().mockImplementation(async () => {
    rows.splice(0);
    return {};
  });
  const read = async (url: unknown, params?: unknown) => {
    if (url === "/api/saved/lists")
      return {
        lists: lists.map((list) => ({
          ...list,
          placeCount: rows.filter((row) => row.listId === list.id).length,
        })),
      };
    if (url === "/api/saved/check")
      return {
        listIds: rows
          .filter((row) => savedRowKey(row) === (params as { placeId: string }).placeId)
          .map((row) => row.listId),
      };
    return { places: [...rows] };
  };
  const get = vi.fn(read);
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async (input: unknown, options: unknown) => {
      const init = options as RequestInit;
      const url = new URL(String(input));
      if (url.pathname.endsWith("/remove")) {
        const { listId, note } = JSON.parse(String(init.body));
        const saved = rows.find((row) => url.pathname.includes(row.id));
        if (saved?.listId !== listId || saved?.note !== note)
          return Response.json({ error: "changed", code: "SAVED_PLACE_CHANGED" }, { status: 409 });
        await remove();
        return Response.json({ ok: true });
      }
      if (init.method === "POST") {
        const value = (await post(url.pathname, JSON.parse(String(init.body)))) as Record<
          string,
          unknown
        >;
        if (url.pathname === "/api/saved/lists") {
          const { id, name, icon, isPrivate } = value;
          return Response.json({ id, name, icon, isPrivate });
        }
        const { sortOrder: _sortOrder, createdAt: _createdAt, ...receipt } = value;
        return Response.json(receipt);
      }
      return Response.json(await get(url.pathname, Object.fromEntries(url.searchParams)));
    }),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  const view = render(
    <QueryClientProvider client={client}>
      <SavePlaceDialog open onClose={() => {}} place={savedPlace} />
    </QueryClientProvider>,
  );
  return {
    rows,
    lists,
    get,
    read,
    finishCreate: () => finishCreate(),
    rejectCreate: () => rejectCreate(new Error("creation failed")),
    rejectPost: () => rejectPost(new Error("save failed")),
    post,
    remove,
    client,
    view,
    finishPost: () => finishPost(),
    deferDelete: () => {
      remove.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishDelete = () => {
              rows.splice(0);
              resolve({});
            };
          }),
      );
    },
    finishDelete: () => finishDelete(),
  };
}
it("leaves the new list's name with Escape and keeps the dialog open", async () => {
  const { client, view } = setup();
  const onClose = vi.fn();
  view.rerender(
    <QueryClientProvider client={client}>
      <SavePlaceDialog open onClose={onClose} place={place} />
    </QueryClientProvider>,
  );
  await userEvent.click(await screen.findByRole("button", { name: "saved.createNewList" }));
  const name = screen.getByPlaceholderText("saved.enterListName");
  await userEvent.type(name, "Trip{Escape}");
  expect(name).not.toBeInTheDocument();
  expect(onClose).not.toHaveBeenCalled();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "saved.createNewList" })).toHaveFocus(),
  );
});

describe("saved-place membership intent", () => {
  it.each([true, false])(
    "removes only a unique primary when multiple rows match (exact %s)",
    async (exact) => {
      const fixture = setup(true);
      await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
      const other = {
        ...row,
        placeId: "fuel:2",
        ids: { osm: "node/1" },
        id: "0193e4a0-0000-7000-8000-000000000102",
        note: "Keep me",
      };
      if (!exact) fixture.rows[0] = { ...other, id: row.id, placeId: "fuel:3" };
      fixture.rows.unshift(other);
      await userEvent.click(screen.getByText("Trip"));
      if (exact) {
        await waitFor(() => expect(fixture.remove).toHaveBeenCalledOnce());
        expect(
          String(vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/remove"))?.[0]),
        ).toContain(row.id);
      } else {
        await screen.findByRole("alert");
        expect(fixture.remove).not.toHaveBeenCalled();
      }
    },
  );
  it("limits a new list's name to what the server accepts", async () => {
    setup();
    await userEvent.click(await screen.findByRole("button", { name: "saved.createNewList" }));
    expect(screen.getByPlaceholderText("saved.enterListName")).toHaveAttribute("maxlength", "200");
  });

  it("invalidates only pending membership when saving a mirrored list fails", async () => {
    session.pending = true;
    const { client, lists } = setup();
    const key = ["savedCheck", false, place.id];
    const signedOut = ["savedCheck", null, place.id];
    act(() => {
      client.setQueryData(["savedLists", false], lists);
      client.setQueryData(key, []);
      client.setQueryData(signedOut, []);
    });
    await userEvent.click(await screen.findByText("Trip"));
    await screen.findByRole("alert");
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    expect(client.getQueryState(signedOut)?.isInvalidated).toBe(false);
  });

  it("recognises a saved map-click place, which stores no id, by its coordinates", async () => {
    const clicked = createPlace({
      primaryScheme: "coordinate",
      ids: { coordinate: "50.123457,8.654321" },
      name: "Dropped pin",
      address: "",
      coordinates: [8.6543212, 50.1234567],
    });
    const key = "coordinate:50.123457,8.654321";
    const fixture = setup(false, clicked);
    await waitFor(() => expect(fixture.client.getQueryData(["savedCheck", "u1", key])).toEqual([]));
    await userEvent.click(screen.getByText("Trip"));
    await act(async () => fixture.finishPost());
    await waitFor(() => expect(fixture.rows).toHaveLength(1));
    expect(fixture.rows[0]).toMatchObject({ placeId: null, lat: 50.1234567, lng: 8.6543212 });

    // A later read, as after reopening the place, finds the row by position.
    await act(async () =>
      fixture.client.invalidateQueries({ queryKey: ["savedCheck", "u1", key] }),
    );
    await waitFor(() =>
      expect(fixture.client.getQueryData(["savedCheck", "u1", key])).toEqual([
        "0193e4a0-0000-7000-8000-000000000001",
      ]),
    );
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());

    // Unticking finds the same row to delete instead of leaving it behind.
    fixture.view.unmount();
    render(
      <QueryClientProvider client={fixture.client}>
        <SavePlaceDialog open onClose={() => {}} place={clicked} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
    await userEvent.click(screen.getByText("Trip"));
    await waitFor(() => expect(fixture.remove).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fixture.rows).toHaveLength(0));
    for (const [, init] of vi.mocked(fetch).mock.calls) {
      expect(new Headers(init?.headers).get("x-openmapx-expected-user")).toBe("u1");
    }
  });

  it("accepts later server membership changes after a save finishes", async () => {
    const fixture = setup();
    await waitFor(() =>
      expect(fixture.client.getQueryData(["savedCheck", "u1", place.id])).toEqual([]),
    );
    await userEvent.click(screen.getByText("Trip"));
    // The server commits before the POST acknowledgement arrives. A refetch
    // sees that membership while the local reconciliation is still running.
    fixture.rows.push(row);
    await act(async () =>
      fixture.client.invalidateQueries({ queryKey: ["savedCheck", "u1", place.id] }),
    );
    await waitFor(() =>
      expect(fixture.client.getQueryData(["savedCheck", "u1", place.id])).toEqual([
        "0193e4a0-0000-7000-8000-000000000001",
      ]),
    );
    await act(async () => fixture.finishPost());
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
    await act(async () =>
      fixture.client.invalidateQueries({ queryKey: ["savedCheck", "u1", place.id] }),
    );
    fixture.rows.splice(0);
    await act(async () =>
      fixture.client.invalidateQueries({ queryKey: ["savedCheck", "u1", place.id] }),
    );
    await waitFor(() =>
      expect(fixture.client.getQueryData(["savedCheck", "u1", place.id])).toEqual([]),
    );
    await waitFor(() => expect(screen.getByRole("checkbox")).not.toBeChecked());
  });
  it.each([2, 3])(
    "honours the final intent after %i clicks during a pending save",
    async (clicks) => {
      const fixture = setup();
      await screen.findByText("Trip");
      await waitFor(() =>
        expect(fixture.client.getQueryData(["savedCheck", "u1", place.id])).toEqual([]),
      );
      for (let i = 0; i < clicks; i++) await userEvent.click(screen.getByText("Trip"));
      expect(fixture.post).toHaveBeenCalledTimes(1);
      await act(async () => fixture.finishPost());
      await waitFor(() => expect(fixture.rows).toHaveLength(clicks === 2 ? 0 : 1));
      await waitFor(() => {
        if (clicks === 2) expect(screen.getByRole("checkbox")).not.toBeChecked();
        else expect(screen.getByRole("checkbox")).toBeChecked();
      });
    },
  );
  it.each(["cancel", "remove", "leave"])("asks before a note is lost: %s", async (choice) => {
    const fixture = setup(true);
    fixture.rows[0] = { ...row, note: "Table by the window" };
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
    await userEvent.click(screen.getByText("Trip"));

    const question = await screen.findByText("saved.removePlaceNoteConfirm");
    expect(screen.getByText("saved.removePlaceTitle")).toBeInTheDocument();
    expect(fixture.remove).not.toHaveBeenCalled();
    if (choice === "remove") {
      await userEvent.click(screen.getByRole("button", { name: "saved.removePlaceAction" }));
      await waitFor(() => expect(fixture.rows).toHaveLength(0));
      await waitFor(() => expect(question).not.toBeInTheDocument());
      expect(screen.getByRole("checkbox")).not.toBeChecked();
      return;
    }
    if (choice === "cancel")
      await userEvent.click(screen.getByRole("button", { name: "common.cancel" }));
    else await reopen(fixture);
    await waitFor(() => expect(question).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
    expect(fixture.remove).not.toHaveBeenCalled();
  });
  it("keeps a note when the dialog closes before the entry is read", async () => {
    const fixture = setup(true);
    fixture.rows[0] = { ...row, note: "Table by the window" };
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
    let finishLookup: () => void = () => {};
    fixture.get.mockImplementation(async (url, params) => {
      if (String(url).endsWith("/places"))
        await new Promise<void>((resolve) => {
          finishLookup = resolve;
        });
      return fixture.read(url, params);
    });
    await userEvent.click(screen.getByText("Trip"));
    await waitFor(() =>
      expect(fixture.get.mock.calls.some(([url]) => String(url).endsWith("/places"))).toBe(true),
    );
    await reopen(fixture);
    await act(async () => finishLookup());

    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
    expect(screen.queryByText("saved.removePlaceNoteConfirm")).toBeNull();
    expect(fixture.remove).not.toHaveBeenCalled();
  });
  it("starts each question about a note on Cancel", async () => {
    const fixture = setup(true);
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
    const [trip] = fixture.lists;
    fixture.lists.push({ ...(trip as SavedList), id: OTHER_LIST, name: "Food" });
    fixture.rows.splice(
      0,
      1,
      { ...row, note: "Table by the window" },
      {
        ...row,
        id: "0193e4a0-0000-7000-8000-000000000103",
        listId: OTHER_LIST,
        note: "Try the soup",
      },
    );
    fixture.get.mockImplementation(async (url, params) =>
      String(url).endsWith("/places")
        ? { places: fixture.rows.filter((entry) => String(url).includes(entry.listId)) }
        : fixture.read(url, params),
    );
    fixture.remove.mockImplementation(async () => {
      fixture.rows.shift();
      return {};
    });
    await act(async () => fixture.client.invalidateQueries());
    await waitFor(() => expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(2));
    // A quick second click lands before the first question covers the lists.
    act(() => {
      screen.getByText("Trip").click();
      screen.getByText("Food").click();
    });

    await userEvent.click(await screen.findByRole("button", { name: "saved.removePlaceAction" }));
    await waitFor(() => expect(fixture.remove).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "common.cancel" })).toHaveFocus(),
    );
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByText("saved.removePlaceNoteConfirm")).toBeNull());
    expect(fixture.remove).toHaveBeenCalledOnce();
    expect(fixture.rows).toHaveLength(1);
  });
  it("asks again when the note changes while the question is open", async () => {
    const fixture = setup(true);
    fixture.rows[0] = { ...row, note: "Table by the window" };
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
    await userEvent.click(screen.getByText("Trip"));
    const question = await screen.findByText("saved.removePlaceNoteConfirm");
    fixture.rows[0] = { ...row, note: "From another tab" };
    await userEvent.click(screen.getByRole("button", { name: "saved.removePlaceAction" }));

    await waitFor(() => expect(question).not.toBeInTheDocument());
    await screen.findByText("saved.removePlaceNoteConfirm");
    expect(screen.getByRole("button", { name: "common.cancel" })).toHaveFocus();
    expect(fixture.remove).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "saved.removePlaceAction" }));
    await waitFor(() => expect(fixture.rows).toHaveLength(0));
    expect(screen.getByRole("checkbox")).not.toBeChecked();
  });
  it("asks about a note that is added right after the entry was read", async () => {
    const fixture = setup(true);
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
    fixture.get.mockImplementation(async (url, params) => {
      const answer = await fixture.read(url, params);
      if (String(url).endsWith("/places")) fixture.rows[0] = { ...row, note: "From another tab" };
      return answer;
    });
    await userEvent.click(screen.getByText("Trip"));

    await screen.findByText("saved.removePlaceNoteConfirm");
    await userEvent.click(screen.getByRole("button", { name: "common.cancel" }));
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
    expect(fixture.remove).not.toHaveBeenCalled();
  });
  it("leaves an entry alone that moves to another list while the question is open", async () => {
    const fixture = setup(true);
    fixture.rows[0] = { ...row, note: "Table by the window" };
    fixture.get.mockImplementation(async (url, params) =>
      String(url).endsWith("/places")
        ? { places: fixture.rows.filter((entry) => String(url).includes(entry.listId)) }
        : fixture.read(url, params),
    );
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
    await userEvent.click(screen.getByText("Trip"));
    await screen.findByText("saved.removePlaceNoteConfirm");
    fixture.rows[0] = { ...row, note: "Table by the window", listId: OTHER_LIST };
    await userEvent.click(screen.getByRole("button", { name: "saved.removePlaceAction" }));

    await waitFor(() => expect(screen.queryByText("saved.removePlaceNoteConfirm")).toBeNull());
    await waitFor(() => expect(screen.getByRole("checkbox")).not.toBeChecked());
    expect(fixture.remove).not.toHaveBeenCalled();
    expect(fixture.rows).toHaveLength(1);
  });
  it("saves again when the user reselects a list during a pending delete", async () => {
    const fixture = setup(true);
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
    fixture.deferDelete();
    await userEvent.click(screen.getByText("Trip"));
    await waitFor(() => expect(fixture.remove).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByText("Trip"));
    await act(async () => fixture.finishDelete());
    await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
    await act(async () => fixture.finishPost());
    await waitFor(() => expect(fixture.rows).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
  });
  it("restores server membership when a save fails", async () => {
    const fixture = setup();
    fixture.post.mockRejectedValue(new Error("offline"));
    await waitFor(() =>
      expect(fixture.client.getQueryData(["savedCheck", "u1", place.id])).toEqual([]),
    );
    await userEvent.click(screen.getByText("Trip"));
    await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("checkbox")).not.toBeChecked());
    expect(fixture.rows).toHaveLength(0);
  });
  it("finishes an old place's pending unsave without checking a newly displayed place", async () => {
    const fixture = setup();
    await waitFor(() =>
      expect(fixture.client.getQueryData(["savedCheck", "u1", place.id])).toEqual([]),
    );
    await userEvent.click(screen.getByText("Trip"));
    await userEvent.click(screen.getByText("Trip"));
    const other = createPlace({
      primaryScheme: "osm",
      ids: { osm: "node/2" },
      name: "Other",
      address: "",
      coordinates: [9, 51],
    });
    fixture.view.rerender(
      <QueryClientProvider client={fixture.client}>
        <SavePlaceDialog open onClose={() => {}} place={other} />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(fixture.client.getQueryData(["savedCheck", "u1", other.id])).toEqual([]),
    );
    await act(async () => fixture.finishPost());
    await waitFor(() => expect(fixture.rows).toHaveLength(0));
    expect(screen.getByRole("checkbox")).not.toBeChecked();
  });
  it("completes the requested unsave even after the dialog unmounts", async () => {
    const fixture = setup();
    await waitFor(() =>
      expect(fixture.client.getQueryData(["savedCheck", "u1", place.id])).toEqual([]),
    );
    await userEvent.click(screen.getByText("Trip"));
    await userEvent.click(screen.getByText("Trip"));
    fixture.view.unmount();
    await act(async () => fixture.finishPost());
    await waitFor(() => expect(fixture.rows).toHaveLength(0));
    expect(fixture.remove).toHaveBeenCalledTimes(1);
  });
});

const other = createPlace({
  primaryScheme: "osm",
  ids: { osm: "node/2" },
  name: "Other",
  address: "",
  coordinates: [9, 51],
});
async function startCreation() {
  await userEvent.click(screen.getByRole("button", { name: "saved.createNewList" }));
  await userEvent.type(screen.getByRole("textbox"), "New list{Enter}");
}
function show(fixture: ReturnType<typeof setup>, open = true, displayed = place) {
  fixture.view.rerender(
    <QueryClientProvider client={fixture.client}>
      <SavePlaceDialog open={open} onClose={() => {}} place={displayed} />
    </QueryClientProvider>,
  );
}
async function reopen(fixture: ReturnType<typeof setup>) {
  show(fixture, false);
  await waitFor(() => expect(screen.queryByRole("checkbox")).toBeNull());
  show(fixture);
}
describe("saved-place failure and creation reconciliation", () => {
  it.each(["remove", "lookup"])(
    "restores membership after failed %s and reopening",
    async (failure) => {
      const fixture = setup(true);
      await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
      let rejectRemoval: (error: Error) => void = () => {};
      if (failure === "remove")
        fixture.remove.mockImplementation(
          () =>
            new Promise((_resolve, reject) => {
              rejectRemoval = reject;
            }),
        );
      else {
        const original = fixture.read;
        fixture.get.mockImplementation((url, params) =>
          String(url).endsWith("/places")
            ? Promise.reject(new Error("lookup failed"))
            : original(url, params),
        );
      }
      await userEvent.click(screen.getByText("Trip"));
      if (failure === "remove") {
        await waitFor(() => expect(fixture.remove).toHaveBeenCalledTimes(1));
        expect(screen.getByRole("checkbox")).not.toBeChecked();
        await act(async () => rejectRemoval(new Error("offline")));
      }
      await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
      expect(fixture.rows).toEqual([row]);
      expect(fixture.client.getQueryData(["savedCheck", "u1", place.id])).toEqual([
        "0193e4a0-0000-7000-8000-000000000001",
      ]);
      if (failure === "lookup") expect(fixture.remove).not.toHaveBeenCalled();
      await reopen(fixture);
      await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
    },
  );
  it.each(["success", "creation failure", "save failure", "switch place"])(
    "binds creation to its requested place: %s",
    async (outcome) => {
      const fixture = setup();
      await waitFor(() =>
        expect(fixture.client.getQueryData(["savedCheck", "u1", place.id])).toEqual([]),
      );
      await startCreation();
      await waitFor(() =>
        expect(fixture.post).toHaveBeenCalledWith("/api/saved/lists", { name: "New list" }),
      );
      if (outcome === "creation failure") {
        await act(async () => fixture.rejectCreate());
        expect(fixture.lists).toHaveLength(1);
        expect(fixture.rows).toHaveLength(0);
        expect(fixture.post).toHaveBeenCalledTimes(1);
        await reopen(fixture);
        expect(screen.getByRole("checkbox")).not.toBeChecked();
        return;
      }
      if (outcome === "switch place") {
        show(fixture, true, other);
        await waitFor(() =>
          expect(fixture.client.getQueryData(["savedCheck", "u1", other.id])).toEqual([]),
        );
      }
      await act(async () => fixture.finishCreate());
      await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(2));
      expect(fixture.post).toHaveBeenLastCalledWith(
        `/api/saved/lists/0193e4a0-0000-7000-8000-000000000002/places`,
        expect.objectContaining({ placeId: place.id, name: place.name, lat: 50, lng: 8 }),
      );
      await act(async () => {
        if (outcome === "save failure") fixture.rejectPost();
        else fixture.finishPost();
      });
      await screen.findByText("New list");
      await waitFor(() =>
        expect(fixture.client.getQueryData(["savedCheck", "u1", place.id])).toEqual(
          outcome === "save failure" ? [] : ["0193e4a0-0000-7000-8000-000000000002"],
        ),
      );
      expect(fixture.rows).toHaveLength(outcome === "save failure" ? 0 : 1);
      if (outcome === "switch place") {
        expect(nth(fixture.rows, 0).placeId).toBe(place.id);
        expect(fixture.client.getQueryData(["savedCheck", "u1", other.id])).toEqual([]);
        expect(
          screen
            .getAllByRole("checkbox")
            .every((checkbox) => !(checkbox as HTMLInputElement).checked),
        ).toBe(true);
      }
      await reopen(fixture);
      await waitFor(() => {
        if (outcome === "save failure")
          expect(screen.getAllByRole("checkbox")[1]).not.toBeChecked();
        else expect(screen.getAllByRole("checkbox")[1]).toBeChecked();
      });
    },
  );
  it("saves into a new list even if the dialog is closed while the list is created", async () => {
    const fixture = setup();
    await screen.findByRole("checkbox");
    await userEvent.click(screen.getByRole("button", { name: "saved.createNewList" }));
    expect(screen.getByRole("button", { name: "saved.createListAction" })).toBeDisabled();
    await userEvent.type(screen.getByRole("textbox"), "New list");
    // Leaving the field creates nothing; the button does.
    await userEvent.tab({ shift: true });
    expect(fixture.post).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "saved.createListAction" }));
    show(fixture, false);
    await waitFor(() => expect(screen.queryByRole("checkbox")).toBeNull());
    await act(async () => fixture.finishCreate());
    await waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(2));
    await act(async () => fixture.finishPost());
    expect(fixture.rows).toHaveLength(1);
  });
  it("discards a stale membership read captured before the final save", async () => {
    const fixture = setup();
    await waitFor(() =>
      expect(fixture.client.getQueryData(["savedCheck", "u1", place.id])).toEqual([]),
    );
    let finishRead!: () => void;
    const original = fixture.read;
    fixture.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishRead = () => resolve({ listIds: [] });
        }),
    );
    act(() => {
      void fixture.client.invalidateQueries({ queryKey: ["savedCheck", "u1", place.id] });
    });
    await userEvent.click(screen.getByText("Trip"));
    fixture.get.mockImplementation(original);
    await act(async () => fixture.finishPost());
    await waitFor(() =>
      expect(fixture.client.getQueryData(["savedCheck", "u1", place.id])).toEqual([
        "0193e4a0-0000-7000-8000-000000000001",
      ]),
    );
    await act(async () => finishRead());
    expect(fixture.client.getQueryData(["savedCheck", "u1", place.id])).toEqual([
      "0193e4a0-0000-7000-8000-000000000001",
    ]);
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(fixture.rows).toEqual([{ ...row, ids: place.ids }]);
    await reopen(fixture);
    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
  });
});

it("captures immutable name/address/coordinate field winners at the save action", async () => {
  const name = { sourceId: "names", name: "Original name supplier" };
  const geometry = { sourceId: "geometry", name: "Original coordinate supplier" };
  const sourced = {
    ...place,
    fieldContributors: { name: [name], address: [], coordinates: [geometry], phone: [name] },
  };
  const fixture = setup(false, sourced);
  await waitFor(() => expect(screen.getByText("Trip")).toBeInTheDocument());
  await userEvent.click(screen.getByText("Trip"));
  await waitFor(() => expect(fixture.post).toHaveBeenCalled());
  expect(nth(fixture.post.mock.calls, 0)[1]).toEqual(
    expect.objectContaining({
      fieldContributors: { name: [name], address: [], lat: [geometry], lng: [geometry] },
    }),
  );
  name.name = "Changed catalogue";
  expect(
    (nth(fixture.post.mock.calls, 0)[1] as { fieldContributors: { name: { name: string }[] } })
      .fieldContributors.name[0]?.name,
  ).toBe("Original name supplier");
  await act(async () => fixture.finishPost());
});
