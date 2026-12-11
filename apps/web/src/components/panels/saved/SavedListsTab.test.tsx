import { ApiClientError, type SavedList } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { nth } from "@/test";

const state = vi.hoisted(() => ({
  lists: [] as SavedList[],
  create: vi.fn(),
  shares: [] as unknown[] | undefined,
}));
vi.mock("./ImportPlacesPicker", () => ({ ImportPlacesPicker: () => null }));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSavedLists: () => ({ data: state.lists, isLoading: false }),
  useCreateList: () => ({ mutate: state.create, isPending: false }),
  useDeleteList: () => ({ mutate: vi.fn() }),
  useShares: () => ({ data: state.shares }),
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
    expect(screen.getAllByText(new RegExp(`^${en.saved.shared} · `))).toHaveLength(1);
    expect(screen.getAllByText(new RegExp(`^${en.saved.private} · `))).toHaveLength(2);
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
