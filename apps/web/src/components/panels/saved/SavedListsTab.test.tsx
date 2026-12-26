import { ApiClientError, type ReceivedList, type SavedList } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { nth } from "@/test";

const state = vi.hoisted(() => ({
  lists: [] as SavedList[],
  create: vi.fn(),
  shares: [] as unknown[] | undefined,
  grants: [] as unknown[],
  received: [] as ReceivedList[],
  remove: vi.fn(),
  leave: vi.fn(),
}));
vi.mock("./ImportPlacesPicker", () => ({ ImportPlacesPicker: () => null }));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSavedLists: () => ({ data: state.lists, isLoading: false }),
  useCreateList: () => ({ mutate: state.create, isPending: false }),
  useDeleteList: () => ({ mutate: state.remove }),
  useShares: () => ({ data: state.shares }),
  useListGrants: () => ({ data: state.grants }),
  useReceivedLists: () => ({ data: state.received }),
  useRevokeListGrant: () => ({ mutate: state.leave }),
}));

const { SavedListsTab } = await import("./SavedListsTab");
const list = (name: string) =>
  ({ id: name, name, icon: null, isPrivate: true, placeCount: 0 }) as unknown as SavedList;

function renderTab() {
  return render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <SavedListsTab />
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  state.create.mockReset();
  state.lists = [list("$favorites")];
  state.shares = [];
  state.grants = [];
  state.received = [];
  state.remove.mockReset();
  state.leave.mockReset();
});

describe("list sharing status", () => {
  const link = (targetId: string, expiresAt: string | null) => ({
    id: `link-${targetId}`,
    targetType: "list",
    targetId,
    mode: "live",
    label: targetId,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    expiresAt,
  });
  it("says shared while an unexpired link names the list, private otherwise", () => {
    state.lists = [list("Trip"), list("Old"), list("Mine")];
    state.shares = [link("Trip", null), link("Old", "2020-01-01T00:00:00.000Z")];
    renderTab();
    expect(screen.getAllByText(new RegExp(`^${en.saved.shared}, `))).toHaveLength(1);
    expect(screen.getAllByText(new RegExp(`^${en.saved.private}, `))).toHaveLength(2);
  });
  it("says shared while another account has access", () => {
    state.lists = [list("Trip"), list("Mine")];
    state.grants = [{ id: "grant", listId: "Trip", recipientName: "Friend" }];
    renderTab();
    expect(screen.getAllByText(new RegExp(`^${en.saved.shared}, `))).toHaveLength(1);
    expect(screen.getAllByText(new RegExp(`^${en.saved.private}, `))).toHaveLength(1);
  });
  it("names neither while the links are unknown", () => {
    state.lists = [list("Trip")];
    state.shares = undefined;
    renderTab();
    expect(screen.queryByText(new RegExp(`${en.saved.shared}|${en.saved.private}`))).toBeNull();
  });
});

describe("creating a list from the Lists tab", () => {
  it("numbers a new unnamed list so it does not repeat an existing name", () => {
    state.lists.push(list(en.saved.untitledList), list(`${en.saved.untitledList} (2)`));
    renderTab();
    fireEvent.click(screen.getByRole("button", { name: en.saved.newList }));
    expect(nth(state.create.mock.calls, 0)[0]).toEqual({ name: `${en.saved.untitledList} (3)` });
  });

  it("explains a refused creation at the list limit", async () => {
    renderTab();
    fireEvent.click(screen.getByRole("button", { name: en.saved.newList }));
    const options = nth(state.create.mock.calls, 0)[1] as { onError: (error: unknown) => void };
    act(() =>
      options.onError(new ApiClientError(409, { error: "limit", code: "SAVED_LIST_LIMIT" }, null)),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("You can have up to 500 lists.");
  });
});

describe("lists other accounts share", () => {
  const received = {
    id: "received",
    name: "$favorites",
    icon: null,
    placeCount: 3,
    grantId: "grant",
    ownerName: "Alex",
  };
  const menuOf = (name: string) =>
    screen.getAllByRole("button", { name: en.saved.itemOptions.replace("{name}", name) });

  it("shows them apart from the reader's own, with their owner", () => {
    renderTab();
    expect(screen.queryByText(en.saved.sharedWithMe)).toBeNull();
    state.received = [received];
    renderTab();
    expect(screen.getByText(en.saved.sharedWithMe)).toBeInTheDocument();
    expect(screen.getByText("3 places, shared by Alex")).toBeInTheDocument();
  });

  it("removes one by ending the access, not by deleting the list", () => {
    state.received = [received];
    renderTab();
    fireEvent.click(nth(menuOf("Favorites"), 1));
    fireEvent.click(screen.getByRole("menuitem", { name: en.saved.removeSharedList }));
    expect(screen.getByText(/new invitation from Alex/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: en.saved.removeSharedListConfirm }));
    expect(state.leave).toHaveBeenCalledWith("grant", expect.anything());
    expect(state.remove).not.toHaveBeenCalled();
  });
});
