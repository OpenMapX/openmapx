import {
  ApiClientError,
  ApiRequestAbortedError,
  type SavedList,
  type SavedPlace,
  usePlaceStore,
  useSavedPlacesStore,
} from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { useState } from "react";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import * as savedPlaceActions from "@/lib/openSavedPlace";
import { nth } from "@/test";

const LEGACY_CUSTOM_LIST = "$trip";
const state = vi.hoisted(() => ({
  places: [] as SavedPlace[],
  placesByList: null as Record<string, SavedPlace[]> | null,
  name: "",
  update: vi.fn(),
  remove: vi.fn(),
  updatePlace: vi.fn(),
  noteWrites: [] as {
    id: number;
    placeId: string;
    value: string;
    status: string;
    error?: unknown;
  }[],
  removePlace: vi.fn(),
  createList: vi.fn(),
  resultRowRenders: 0,
}));
vi.mock("@emoji-mart/react", () => ({ default: () => null }));
vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => ({ flyTo: vi.fn() }) }));
vi.mock("@openmapx/integration-framework/react", () => ({
  useIntegrationRegistry: () => ({ findDataSource: () => undefined, getAll: () => [] }),
}));
vi.mock("./ShareListDialog", () => ({ ShareListDialog: () => null }));
vi.mock("@/components/ui/ResultListItem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/ResultListItem")>();
  return {
    ...actual,
    ResultListItem: (props: Parameters<typeof actual.ResultListItem>[0]) => {
      state.resultRowRenders++;
      return actual.ResultListItem(props);
    },
  };
});
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSavedLists: () => ({
    data: [
      { id: "list-1", name: state.name, icon: null, isPrivate: true, placeCount: 0 } as SavedList,
      {
        id: "list-2",
        name: "Second list",
        icon: null,
        isPrivate: true,
        placeCount: 0,
      } as SavedList,
    ],
  }),
  useSavedListPlaces: (listId: string | null) => ({
    data: (listId && state.placesByList?.[listId]) ?? state.places,
    isLoading: false,
  }),
  useUpdateList: () => ({ mutate: state.update }),
  useDeleteList: () => ({ mutate: state.remove }),
  useCreateList: () => {
    const [isPending, setPending] = useState(false);
    const mutateAsync = (data: { name: string }) => {
      setPending(true);
      return state.createList(data).finally(() => setPending(false));
    };
    return { isPending, mutateAsync };
  },
  useUpdatePlace: (id: string) => ({
    noteWrites: state.noteWrites.filter((write) => write.placeId === id),
    discardFailedNotes: () => {
      state.noteWrites = state.noteWrites.filter(
        (write) => write.placeId !== id || write.status !== "error",
      );
    },
    mutate: (data: object, options: unknown) => state.updatePlace({ id, ...data }, options),
    mutateAsync: (data: object) =>
      new Promise<void>((onSuccess, onError) => {
        state.updatePlace({ id, ...data }, { onSuccess, onError });
      }),
  }),
  useRemovePlace: () => ({ mutate: state.removePlace }),
  useShares: () => ({ data: [] }),
  useListGrants: () => ({ data: [] }),
}));

const { SavedListDetail } = await import("./SavedListDetail");
const detail = () => (
  <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
    <SavedListDetail />
  </NextIntlClientProvider>
);
const renderDetail = () => render(detail());

beforeEach(() => {
  state.name = LEGACY_CUSTOM_LIST;
  state.places = [];
  state.placesByList = null;
  state.resultRowRenders = 0;
  state.update.mockClear();
  state.remove.mockClear();
  state.updatePlace.mockClear();
  state.noteWrites = [];
  state.removePlace.mockReset();
  useSavedPlacesStore.getState().selectList("list-1");
});

describe("saved list name ownership", () => {
  it("shows the literal legacy name and lets its owner rename it", () => {
    renderDetail();
    const input = screen.getByRole("textbox");
    expect(input).toHaveValue("$trip");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "Trip" } });
    fireEvent.blur(input);
    expect(state.update).toHaveBeenCalledWith({ id: "list-1", name: "Trip" }, expect.any(Object));
  });

  it("edits a name as long as an import may give a list", () => {
    state.name = "n".repeat(120);
    renderDetail();
    const input = screen.getByRole("textbox");
    expect(input).toHaveAttribute("maxlength", "200");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "n".repeat(119) } });
    expect(input).toHaveValue("n".repeat(119));
    expect(screen.getByText("119/200")).toBeInTheDocument();
    fireEvent.blur(input);
    expect(state.update).toHaveBeenCalledWith(
      { id: "list-1", name: "n".repeat(119) },
      expect.any(Object),
    );
  });

  it("explains a rename that repeats another list's name", async () => {
    renderDetail();
    const input = screen.getByRole("textbox");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "Taken" } });
    fireEvent.blur(input);
    const options = nth(state.update.mock.calls, 0)[1] as { onError: (error: unknown) => void };
    act(() =>
      options.onError(
        new ApiClientError(409, { error: "taken", code: "SAVED_LIST_NAME_TAKEN" }, null),
      ),
    );
    expect(await screen.findByText(en.saved.listNameTaken)).toBeInTheDocument();
  });

  it.each(["$favorites", "$wantToGo", "$starredPlaces"])(
    "keeps %s translated and read-only",
    (name) => {
      state.name = name;
      renderDetail();
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
      const label = en.saved[name.slice(1) as keyof typeof en.saved];
      assert(typeof label === "string", `${name} has no translated label`);
      expect(screen.getByText(label)).toBeInTheDocument();
    },
  );
});

it("offers only actions that do something in the list header", () => {
  renderDetail();
  expect(screen.getByRole("button", { name: "Share" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Add place" })).not.toBeInTheDocument();
});

it("shows frozen row credits and reconstructs selected details with exact field snapshots", () => {
  const receipt = { sourceId: "original", name: "Original row publisher" };
  const geometry = { sourceId: "coordinate", name: "Coordinate publisher" };
  state.places = [
    {
      id: "saved-1",
      listId: "list-1",
      placeId: null,
      note: null,
      sortOrder: 0,
      createdAt: "2026-10-15T00:00:00Z",
      name: "Saved name",
      address: "Saved address",
      lat: 50,
      lng: 8,
      fieldContributors: { name: [receipt], address: [], lat: [geometry], lng: [] },
    },
  ];
  renderDetail();
  expect(screen.getByText("Original row publisher")).toBeInTheDocument();
  expect(screen.queryByText("Coordinate publisher")).not.toBeInTheDocument();
  fireEvent.click(screen.getByText("Saved name"));
  expect(usePlaceStore.getState().selectedPlace?.fieldContributors).toEqual({
    name: [receipt],
    address: [],
    coordinates: [geometry],
    "coordinates.1": [geometry],
    "coordinates.0": [],
  });
});

it("shares a single plain notice and disclosure across saved rows and drops replaced suppliers", () => {
  const receipt = { sourceId: "shared", name: "Shared saved supplier" };
  const row = (id: string): SavedPlace => ({
    id,
    listId: "list-1",
    placeId: null,
    note: null,
    sortOrder: 0,
    createdAt: "2026-10-16T00:00:00Z",
    name: id,
    address: "Address",
    lat: 50,
    lng: 8,
    fieldContributors: { name: [receipt], address: [] },
  });
  state.places = [row("one"), row("two")];
  const view = renderDetail();
  expect(screen.getByText("Shared saved supplier")).toBeVisible();
  expect(screen.getAllByRole("button", { name: "Credits" })).toHaveLength(1);
  state.places = [
    {
      ...row("three"),
      fieldContributors: { name: [{ sourceId: "new", name: "New saved supplier" }] },
    },
  ];
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <SavedListDetail />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByText("Shared saved supplier")).not.toBeInTheDocument();
  expect(screen.getByText("New saved supplier")).toBeInTheDocument();
});

it("adds and edits notes without opening the place, and opens rows through openSavedPlace", () => {
  const place: SavedPlace = {
    id: "note-place",
    listId: "list-1",
    name: "Public landmark",
    address: null,
    placeId: null,
    note: null,
    sortOrder: 0,
    lat: 51,
    lng: 8,
    createdAt: "2026-10-20T00:00:00Z",
  };
  state.places = [place];
  const open = vi.spyOn(savedPlaceActions, "openSavedPlace");
  const view = renderDetail();
  fireEvent.click(screen.getByRole("button", { name: "Add note" }));
  expect(open).not.toHaveBeenCalled();
  const note = screen.getByPlaceholderText("Note");
  fireEvent.change(note, { target: { value: "Visit in daylight" } });
  fireEvent.keyDown(note, { key: "Enter" });
  expect(state.updatePlace).toHaveBeenCalledWith(
    { id: "note-place", note: "Visit in daylight" },
    expect.objectContaining({ onSuccess: expect.any(Function) }),
  );
  fireEvent.keyDown(note, { key: "Escape" });
  state.places = [{ ...place, note: "Visit in daylight" }];
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <SavedListDetail />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByRole("button", { name: "Visit in daylight" })).not.toBeInTheDocument();
  expect(screen.getByText("Visit in daylight")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
  expect(screen.getByPlaceholderText("Note")).toHaveValue("Visit in daylight");
  expect(open).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Escape" });
  fireEvent.click(screen.getByRole("button", { name: /^Public landmark/ }));
  expect(open).toHaveBeenCalledWith(state.places[0], expect.any(Function));
});

it("keeps the lines of a note while it is edited", () => {
  const note = "Try the strudel\n\nTags: food, vienna";
  state.places = [
    {
      id: "note-place",
      listId: "list-1",
      name: "Public landmark",
      address: null,
      placeId: null,
      note,
      sortOrder: 0,
      lat: 51,
      lng: 8,
      createdAt: "2026-10-20T00:00:00Z",
    },
  ];
  renderDetail();
  fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
  const field = screen.getByPlaceholderText("Note");
  expect(field).toHaveValue(note);
  expect(fireEvent.keyDown(field, { key: "Enter", shiftKey: true })).toBe(true);
  expect(state.updatePlace).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: `${note}, cake` } });
  expect(fireEvent.keyDown(field, { key: "Enter" })).toBe(false);
  expect(state.updatePlace).toHaveBeenCalledWith(
    { id: "note-place", note: `${note}, cake` },
    expect.anything(),
  );
});

it("ends a note edit with Escape, but not while an input method composes text", () => {
  state.places = [
    {
      id: "note-place",
      listId: "list-1",
      name: "Public landmark",
      address: null,
      placeId: null,
      note: null,
      sortOrder: 0,
      lat: 51,
      lng: 8,
      createdAt: "2026-10-20T00:00:00Z",
    },
  ];
  renderDetail();
  fireEvent.click(screen.getByRole("button", { name: "Add note" }));
  for (const key of ["Enter", "Escape"]) {
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key, isComposing: true });
  }
  expect(state.updatePlace).not.toHaveBeenCalled();
  const passedOn = fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Escape" });
  expect(passedOn).toBe(false);
  expect(screen.queryByPlaceholderText("Note")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Add note" })).toHaveFocus();
});

describe("tidying a list", () => {
  const cafe: SavedPlace = {
    id: "cafe",
    listId: "list-1",
    name: "Café",
    address: null,
    placeId: null,
    note: "By the window",
    sortOrder: 0,
    lat: 51,
    lng: 8,
    createdAt: "2026-10-20T00:00:00Z",
  };
  const choose = (action: string) => {
    fireEvent.click(screen.getByRole("button", { name: "Options for Café" }));
    fireEvent.click(screen.getByRole("menuitem", { name: action }));
  };

  it("moves a place to another list and says so", async () => {
    state.places = [cafe];
    renderDetail();
    choose("Move to another list…");
    const dialog = within(screen.getByRole("dialog", { name: "Move “Café” to" }));
    // The list it is in is not on offer.
    expect(dialog.queryByRole("button", { name: LEGACY_CUSTOM_LIST })).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Second list" }));
    expect(state.updatePlace).toHaveBeenCalledExactlyOnceWith(
      { id: "cafe", listId: "list-2" },
      expect.anything(),
    );
    const options = nth(state.updatePlace.mock.calls, 0)[1] as Record<
      "onSuccess" | "onError",
      (error?: unknown) => void
    >;
    act(() =>
      options.onError(
        new ApiClientError(409, { error: "there", code: "SAVED_PLACE_DUPLICATE" }, null),
      ),
    );
    expect(dialog.getByText(en.saved.placeAlreadyInList)).toBeInTheDocument();
    act(() => options.onSuccess());
    expect(await screen.findByText("Moved to “Second list”")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("offers no other list while a new one for the place is being created", async () => {
    let created!: (list: Pick<SavedList, "id" | "name">) => void;
    state.createList.mockReturnValue(new Promise((resolve) => (created = resolve)));
    state.places = [cafe];
    renderDetail();
    choose("Move to another list…");
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "New list" }));
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "Cafés" } });
    fireEvent.click(dialog.getByRole("button", { name: "Create" }));
    expect(dialog.getByRole("button", { name: "Second list" })).toBeDisabled();
    expect(dialog.getByRole("button", { name: "Close" })).toBeDisabled();
    expect(state.updatePlace).not.toHaveBeenCalled();
    await act(async () => created({ id: "list-3", name: "Cafés" }));
    expect(state.updatePlace).toHaveBeenCalledExactlyOnceWith(
      { id: "cafe", listId: "list-3" },
      expect.anything(),
    );
  });

  it("asks before it removes a place, and mentions the note", () => {
    state.places = [cafe];
    renderDetail();
    choose("Remove from list");
    expect(screen.getByRole("dialog", { name: "Remove “Café” from “$trip”?" })).toHaveTextContent(
      en.saved.removePlaceNoteConfirm,
    );
    expect(state.removePlace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(state.removePlace).toHaveBeenCalledExactlyOnceWith(cafe, expect.anything());
  });

  it("asks about the note that was saved while the menu was open", () => {
    state.places = [{ ...cafe, note: null }];
    const view = renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Options for Café" }));
    state.places = [cafe];
    view.rerender(detail());
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from list" }));
    expect(screen.getByRole("dialog")).toHaveTextContent(en.saved.removePlaceNoteConfirm);
  });

  it("closes the question and says why when the place has changed since", async () => {
    const changed = { error: "changed", code: "SAVED_PLACE_CHANGED" };
    state.removePlace.mockImplementation((_place, options) =>
      options.onError(new ApiClientError(409, changed, null)),
    );
    state.places = [cafe];
    renderDetail();
    choose("Remove from list");
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(await screen.findByText(en.saved.placeChanged)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("saved note editor ownership", () => {
  const notePlace = (id: string, note: string | null = null): SavedPlace => ({
    id,
    listId: "list-1",
    name: `Place ${id}`,
    address: null,
    placeId: null,
    note,
    sortOrder: 0,
    lat: 51,
    lng: 8,
    createdAt: "2026-10-23T00:00:00Z",
  });
  const settle = async (
    call: number,
    outcome: "onSuccess" | "onError" = "onSuccess",
    error?: unknown,
  ) => {
    const options = nth(state.updatePlace.mock.calls, call)[1];
    await act(async () => options[outcome](error));
  };
  const draft = (value: string) => {
    fireEvent.change(screen.getByPlaceholderText("Note"), { target: { value } });
  };

  it.each(["blur", "Enter"])("leaves a refreshed note alone on an untouched %s", (action) => {
    state.places = [notePlace("a", "Old")];
    const view = renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    state.places = [notePlace("a", "Changed elsewhere")];
    view.rerender(detail());
    const input = screen.getByPlaceholderText("Note");
    if (action === "blur") fireEvent.blur(input);
    else fireEvent.keyDown(input, { key: "Enter" });
    expect(state.updatePlace).not.toHaveBeenCalled();
    expect(screen.getByText("Changed elsewhere")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Note")).not.toBeInTheDocument();
  });

  it("lets a failed save retry without sending the same draft twice while pending", async () => {
    state.places = [notePlace("a", "Old")];
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    draft("New");
    const input = screen.getByPlaceholderText("Note");
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.blur(input);
    expect(state.updatePlace).toHaveBeenCalledTimes(1);
    await settle(0, "onError");
    expect(input).toHaveValue("New");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(state.updatePlace).toHaveBeenCalledTimes(2);
    await settle(1);
    expect(screen.queryByPlaceholderText("Note")).not.toBeInTheDocument();
  });

  it("counts a trimmed repeat as the same pending save even after editing", async () => {
    state.places = [notePlace("a", "Old")];
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    draft("New");
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Enter" });
    draft("New ");
    fireEvent.blur(screen.getByPlaceholderText("Note"));
    expect(state.updatePlace).toHaveBeenCalledTimes(1);
    await settle(0);
    expect(screen.queryByPlaceholderText("Note")).not.toBeInTheDocument();
  });

  it("does not restore stale text when reverting after a rejected save", async () => {
    state.places = [notePlace("a", "Old")];
    const view = renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    draft("New");
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Enter" });
    const error = new ApiClientError(400, { error: "Rejected" }, null);
    await settle(0, "onError", error);
    state.noteWrites = [{ id: 1, placeId: "a", value: "New", status: "error", error }];
    state.places = [notePlace("a", "Changed elsewhere")];
    view.rerender(detail());
    draft("Old");
    fireEvent.blur(screen.getByPlaceholderText("Note"));
    expect(state.updatePlace).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Changed elsewhere")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    expect(screen.getByPlaceholderText("Note")).toHaveValue("Changed elsewhere");
  });

  it.each([
    new TypeError("Connection lost"),
    new ApiRequestAbortedError("timeout"),
    new ApiClientError(500, { error: "Unknown" }, null),
  ])("sends a revert when the server may have applied the first save (%s)", async (error) => {
    state.places = [notePlace("a", "Old")];
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    draft("New");
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Enter" });
    await settle(0, "onError", error);
    draft("Old");
    fireEvent.blur(screen.getByPlaceholderText("Note"));
    expect(state.updatePlace.mock.calls.map(([place]) => place.note)).toEqual(["New", "Old"]);
  });

  it.each(["New", ""])(
    "reopens a pending draft %j and allows another attempt after failure",
    async (value) => {
      state.places = [notePlace("a", "Old"), notePlace("b")];
      const view = renderDetail();
      fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
      draft(value);
      fireEvent.blur(screen.getByPlaceholderText("Note"));
      state.noteWrites = [{ id: 1, placeId: "a", value, status: "pending" }];
      fireEvent.click(screen.getByRole("button", { name: "Add note" }));
      expect(screen.getByPlaceholderText("Note")).toHaveValue("");
      fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
      const input = screen.getByPlaceholderText("Note");
      expect(input).toHaveValue(value);
      fireEvent.keyDown(input, { key: "Enter" });
      expect(state.updatePlace).toHaveBeenCalledTimes(1);
      await settle(0, "onError", new TypeError("Offline"));
      state.noteWrites = [
        { id: 1, placeId: "a", value, status: "error", error: new TypeError("Offline") },
      ];
      state.places = [notePlace("a", "Old"), notePlace("b")];
      view.rerender(detail());
      fireEvent.keyDown(input, { key: "Enter" });
      expect(state.updatePlace.mock.calls.map(([place]) => place.note)).toEqual([
        value || null,
        value || null,
      ]);
    },
  );

  it("restores a failed note until the user discards it with Escape", () => {
    state.places = [notePlace("a", "Old")];
    state.noteWrites = [
      { id: 1, placeId: "a", value: "New", status: "error", error: new TypeError("Offline") },
    ];
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    expect(screen.getByPlaceholderText("Note")).toHaveValue("New");
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    expect(screen.getByPlaceholderText("Note")).toHaveValue("Old");
  });

  it("sends a revert when a queued save fails after a predecessor succeeds", () => {
    state.places = [notePlace("a", "Old")];
    state.noteWrites = [
      { id: 1, placeId: "a", value: "First", status: "pending" },
      { id: 2, placeId: "a", value: "Second", status: "pending" },
    ];
    const view = renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    expect(screen.getByPlaceholderText("Note")).toHaveValue("Second");
    state.noteWrites = [
      { id: 1, placeId: "a", value: "First", status: "success" },
      {
        id: 2,
        placeId: "a",
        value: "Second",
        status: "error",
        error: new ApiClientError(400, { error: "Rejected" }, null),
      },
    ];
    state.places = [notePlace("a", "Old")];
    view.rerender(detail());
    draft("Old");
    fireEvent.blur(screen.getByPlaceholderText("Note"));
    expect(state.updatePlace).toHaveBeenCalledWith({ id: "a", note: "Old" }, expect.anything());
  });

  it("can restore the cached value after reopening a pending edit", () => {
    state.places = [notePlace("a", "Old")];
    state.noteWrites = [{ id: 1, placeId: "a", value: "New", status: "pending" }];
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    expect(screen.getByPlaceholderText("Note")).toHaveValue("New");
    draft("Old");
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Enter" });
    expect(nth(state.updatePlace.mock.calls, 0)[0]).toEqual({ id: "a", note: "Old" });
  });

  it("remembers a successful save when the following edit fails", async () => {
    state.places = [notePlace("a", "Old")];
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    draft("New");
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Enter" });
    draft("Another");
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Enter" });
    await settle(0);
    await settle(1, "onError");
    draft("Old");
    fireEvent.blur(screen.getByPlaceholderText("Note"));
    expect(state.updatePlace.mock.calls.map(([place]) => place.note)).toEqual([
      "New",
      "Another",
      "Old",
    ]);
  });

  it("can restore the original note while a changed version is being saved", async () => {
    state.places = [notePlace("a", "Original")];
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    draft("First change");
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Enter" });
    draft("Original");
    fireEvent.blur(screen.getByPlaceholderText("Note"));
    expect(state.updatePlace.mock.calls.map(([place]) => place.note)).toEqual([
      "First change",
      "Original",
    ]);
    await settle(0);
    expect(screen.getByPlaceholderText("Note")).toHaveValue("Original");
    await settle(1);
    expect(screen.queryByPlaceholderText("Note")).not.toBeInTheDocument();
  });

  it("keeps a different place's editor open when an earlier save succeeds", async () => {
    state.places = [notePlace("a"), notePlace("b", "Existing")];
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    draft("Saved A");
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    draft("Unsaved B draft");
    await settle(0);
    expect(screen.getByPlaceholderText("Note")).toHaveValue("Unsaved B draft");
  });

  it("keeps a second place's editor opened from a blurred save", async () => {
    state.places = [notePlace("a"), notePlace("b")];
    renderDetail();
    fireEvent.click(nth(screen.getAllByRole("button", { name: "Add note" }), 0));
    draft("Saved A");
    fireEvent.blur(screen.getByPlaceholderText("Note"));
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    draft("Unsaved B draft");
    await settle(0);
    expect(screen.getByPlaceholderText("Note")).toHaveValue("Unsaved B draft");
  });

  it("keeps a reopened editor for the same place after cancelling a pending save", async () => {
    state.places = [notePlace("a")];
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    draft("Same text");
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Enter" });
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    draft("Same text");
    await settle(0);
    expect(screen.getByPlaceholderText("Note")).toHaveValue("Same text");
  });

  it("keeps text typed after a save was submitted and sends the earlier trimmed snapshot", async () => {
    state.places = [notePlace("a")];
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    draft("  First  ");
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Enter" });
    draft("First and more");
    await settle(0);
    expect(screen.getByPlaceholderText("Note")).toHaveValue("First and more");
    expect(nth(state.updatePlace.mock.calls, 0)[0]).toEqual({ id: "a", note: "First" });
  });

  it("lets only the matching save close its editor and ignores a late duplicate completion", async () => {
    state.places = [notePlace("a"), notePlace("b")];
    renderDetail();
    fireEvent.click(nth(screen.getAllByRole("button", { name: "Add note" }), 0));
    draft("Saved A");
    fireEvent.blur(screen.getByPlaceholderText("Note"));
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    draft("Saved B");
    fireEvent.blur(screen.getByPlaceholderText("Note"));
    await settle(0);
    expect(screen.getByPlaceholderText("Note")).toHaveValue("Saved B");
    await settle(1);
    expect(screen.queryByPlaceholderText("Note")).not.toBeInTheDocument();

    fireEvent.click(nth(screen.getAllByRole("button", { name: "Add note" }), 0));
    draft("Again");
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Enter" });
    fireEvent.blur(screen.getByPlaceholderText("Note"));
    await settle(2);
    expect(screen.queryByPlaceholderText("Note")).not.toBeInTheDocument();
    fireEvent.click(nth(screen.getAllByRole("button", { name: "Add note" }), 0));
    draft("Reopened");
    expect(state.updatePlace).toHaveBeenCalledTimes(3);
    await settle(2);
    expect(screen.getByPlaceholderText("Note")).toHaveValue("Reopened");
  });

  it("closes the submitted editor on success and sends null for blank notes", async () => {
    state.places = [notePlace("a", "Old")];
    const open = vi.spyOn(savedPlaceActions, "openSavedPlace");
    open.mockClear();
    renderDetail();
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    draft("   ");
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Enter" });
    expect(nth(state.updatePlace.mock.calls, 0)[0]).toEqual({ id: "a", note: null });
    await settle(0);
    expect(screen.queryByPlaceholderText("Note")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    fireEvent.keyDown(screen.getByPlaceholderText("Note"), { key: "Escape" });
    expect(screen.queryByPlaceholderText("Note")).not.toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
  });

  it("does not re-render sibling rows while typing a note, keeps draft on error, and resets when switching lists", () => {
    const list1Places = Array.from({ length: 12 }, (_, i) =>
      notePlace(`p-${i}`, i === 0 ? "Initial" : null),
    );
    const list2Places = [
      { ...notePlace("p-0", "Other list note"), listId: "list-2", name: "List 2 place" },
    ];
    state.placesByList = { "list-1": list1Places, "list-2": list2Places };

    renderDetail();
    expect(state.resultRowRenders).toBe(12);

    state.resultRowRenders = 0;
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    const input = screen.getByPlaceholderText("Note");
    for (const next of ["Initial!", "Initial! ", "Initial! More", "Initial! More text"]) {
      fireEvent.change(input, { target: { value: next } });
    }
    // Opening and typing in the isolated note editor never re-renders sibling rows.
    expect(state.resultRowRenders).toBe(0);

    // Failed save (onSuccess never called) keeps the draft open for retry.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(state.updatePlace).toHaveBeenCalledWith(
      { id: "p-0", note: "Initial! More text" },
      expect.objectContaining({ onSuccess: expect.any(Function) }),
    );
    expect(screen.getByPlaceholderText("Note")).toHaveValue("Initial! More text");

    // Switching lists closes any active note editor even if a place shares an id.
    act(() => useSavedPlacesStore.getState().selectList("list-2"));
    expect(screen.queryByPlaceholderText("Note")).not.toBeInTheDocument();
    expect(screen.getByText("Other list note")).toBeInTheDocument();

    // Switching back to the first list does not reopen the previous draft.
    act(() => useSavedPlacesStore.getState().selectList("list-1"));
    expect(screen.queryByPlaceholderText("Note")).not.toBeInTheDocument();
  });
});

it("names the list and keeps the confirmation open until deletion succeeds", async () => {
  renderDetail();
  fireEvent.click(screen.getByRole("button", { name: /\$trip/ }));
  fireEvent.click(await screen.findByRole("menuitem", { name: en.saved.deleteList }));
  const dialog = await screen.findByRole("dialog", { name: /\$trip/ });
  fireEvent.click(screen.getByRole("button", { name: en.saved.delete }));
  expect(state.remove).toHaveBeenCalledWith("list-1", expect.any(Object));
  expect(dialog).toBeVisible();
  expect(useSavedPlacesStore.getState().selectedListId).toBe("list-1");
  act(() => nth(state.remove.mock.calls, 0)[1].onSuccess());
  expect(useSavedPlacesStore.getState().selectedListId).toBeNull();
});
