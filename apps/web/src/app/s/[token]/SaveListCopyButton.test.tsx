import { PANEL, type PublicListShare, useSavedPlacesStore, useSidebarStore } from "@openmapx/core";
import { savedImportSchema } from "@openmapx/core/saved-places-sdk";
import { en } from "@openmapx/i18n";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, expect, it, vi } from "vitest";
import { nth } from "@/test";

const router = { push: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const state = vi.hoisted(() => ({
  user: null as { id: string } | null,
  save: vi.fn(),
  saved: false,
  listsLoading: false,
  refetchLists: vi.fn(),
}));
vi.mock("@/components/auth/AuthDialog", () => ({
  AuthDialog: ({ open, callbackPath, notice }: Record<string, unknown>) =>
    open ? (
      <div role="dialog">
        {String(callbackPath)} {String(notice)}
      </div>
    ) : null,
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSession: () => ({ data: state.user ? { user: state.user } : null, isPending: false }),
  useImportPlaces: () => ({ mutate: state.save, isPending: false, isSuccess: state.saved }),
  useSavedLists: () => ({ isLoading: state.listsLoading, refetch: state.refetchLists }),
}));
const { SaveListCopyButton } = await import("./SaveListCopyButton");

const TOKEN = "abcdefghijklmnopqrst";
const receipt = { sourceId: "source", name: "Place supplier" };
const press = (name: string) => {
  const share: PublicListShare = {
    type: "list",
    mode: "live",
    name,
    icon: "flag",
    places: [
      {
        name: "Torre de Belém",
        address: "Avenida Brasília",
        lat: 38.69,
        lng: -9.21,
        placeId: "osm:way/1",
        ids: { osm: "way/1" },
        fieldContributors: { name: [receipt] },
      },
      { name: "", address: null, lat: 38.71, lng: -9.13, placeId: null },
    ],
  };
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <SaveListCopyButton share={share} token={TOKEN} />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: en.share.saveCopy }));
};

beforeEach(() => {
  Object.assign(state, { user: { id: "me" }, saved: false, listsLoading: false });
  vi.clearAllMocks();
  useSavedPlacesStore.getState().clearSelectedList();
  useSidebarStore.getState().closeAll();
});

it("saves the places with their identities and credits, then opens the new list", async () => {
  press("Lisbon");
  const [input, callbacks] = nth(state.save.mock.calls, 0);
  expect(savedImportSchema.parse(input)).toEqual({
    target: { name: "Lisbon" },
    places: [
      {
        name: "Torre de Belém",
        address: "Avenida Brasília",
        lat: 38.69,
        lng: -9.21,
        placeId: "osm:way/1",
        ids: { osm: "way/1" },
        fieldContributors: { name: [receipt] },
      },
      { name: "38.710000,-9.130000", lat: 38.71, lng: -9.13 },
    ],
  });
  const refetched = Promise.withResolvers<void>();
  state.refetchLists.mockReturnValue(refetched.promise);
  void callbacks.onSuccess({ listId: "copy" });
  expect(router.push).not.toHaveBeenCalled();
  await act(async () => refetched.resolve());
  expect(useSavedPlacesStore.getState().selectedListId).toBe("copy");
  expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.SAVED);
  expect(router.push).toHaveBeenCalledWith("/");
});

it.each([
  ["$favorites", "Favorites"],
  ["$trip", "trip"],
  ["$", "Shared list"],
])("names the copy of %s %s", (name, expected) => {
  press(name);
  expect(nth(state.save.mock.calls, 0)[0].target).toEqual({ name: expected });
});

it("asks a signed-out reader to sign in and returns them to the list", () => {
  state.user = null;
  press("Lisbon");
  expect(state.save).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog")).toHaveTextContent(
    `/s/${TOKEN} Sign in to save a copy of this list to your lists.`,
  );
});

it.each([{ listsLoading: true }, { saved: true }])("saves nothing while %o", (busy) => {
  Object.assign(state, busy);
  press("Lisbon");
  expect(state.save).not.toHaveBeenCalled();
});
