import type { ReceivedList, ReceivedPlace } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, expect, it, vi } from "vitest";
import * as savedPlaceActions from "@/lib/openSavedPlace";

const state = vi.hoisted(() => ({
  lists: [] as ReceivedList[] | undefined,
  places: [] as ReceivedPlace[] | null | undefined,
  refetch: vi.fn(),
}));
vi.mock("@emoji-mart/react", () => ({ default: () => null }));
vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => ({ flyTo: vi.fn() }) }));
vi.mock("@openmapx/integration-framework/react", () => ({
  useIntegrationRegistry: () => ({ findDataSource: () => undefined, getAll: () => [] }),
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useReceivedLists: () => ({ data: state.lists }),
  useReceivedListPlaces: () => ({
    data: state.places,
    isError: state.places === undefined,
    refetch: state.refetch,
  }),
}));

const { ReceivedListDetail } = await import("./ReceivedListDetail");
const place: ReceivedPlace = {
  id: "place",
  listId: "list",
  name: "Lake",
  address: "Shore 1",
  lat: 52,
  lng: 13,
  placeId: null,
};
const renderDetail = () =>
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <ReceivedListDetail listId="list" />
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  state.lists = [
    { id: "list", name: "Trip", icon: "🏕️", placeCount: 1, grantId: "grant", ownerName: "Alex" },
  ];
  state.places = [place];
});

it("names the owner and opens places, but offers no change to the list", () => {
  const open = vi.spyOn(savedPlaceActions, "openSavedPlace").mockImplementation(() => {});
  renderDetail();
  expect(screen.getByText("Trip")).toBeInTheDocument();
  expect(screen.getByText("1 place, shared by Alex")).toBeInTheDocument();
  expect(screen.queryByRole("textbox")).toBeNull();
  for (const name of [en.saved.addNote, en.saved.share, en.saved.changeIcon])
    expect(screen.queryByRole("button", { name })).toBeNull();
  fireEvent.click(screen.getByText("Lake"));
  expect(open).toHaveBeenCalledWith(place, expect.any(Function));
});

it.each([
  ["its places", () => (state.places = null)],
  ["the shared lists", () => (state.lists = [])],
])("says when a list is no longer shared according to %s", (_source, end) => {
  end();
  renderDetail();
  expect(screen.getByText(en.saved.listUnavailable)).toBeInTheDocument();
  expect(screen.queryByText("Lake")).toBeNull();
});

it("offers another try instead of an empty list when the places do not load", () => {
  state.places = undefined;
  renderDetail();
  expect(screen.queryByText("0 places")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: en.common.retry }));
  expect(state.refetch).toHaveBeenCalledOnce();
});
