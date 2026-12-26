import { useSavedPlacesStore } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  own: undefined as { id: string }[] | undefined,
}));
vi.mock("./SavedListDetail", () => ({ SavedListDetail: () => "own list" }));
vi.mock("./ReceivedListDetail", () => ({ ReceivedListDetail: () => "received list" }));
vi.mock("./SavedListsTab", () => ({ SavedListsTab: () => null }));
vi.mock("./SavedLabeledTab", () => ({ SavedLabeledTab: () => null }));
vi.mock("./SavedTripsTab", () => ({ SavedTripsTab: () => null }));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSession: () => ({ data: { user: { id: "reader" } }, isPending: false }),
  useSavedLists: () => ({ data: state.own }),
}));
const { SavedPlacesContent } = await import("./SavedPlacesContent");

beforeEach(() => useSavedPlacesStore.setState({ selectedListId: "list" }));

it.each([
  ["one of the reader's own lists", "own list", [{ id: "list" }]],
  ["a list while their own are unknown", "own list", undefined],
  ["any other list", "received list", []],
])("opens the view for %s", (_name, view, own) => {
  state.own = own;
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SavedPlacesContent />
    </NextIntlClientProvider>,
  );
  expect(screen.getByText(view)).toBeInTheDocument();
});
