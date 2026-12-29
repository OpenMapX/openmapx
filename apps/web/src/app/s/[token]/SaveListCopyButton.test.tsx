import {
  ApiClientError,
  PANEL,
  type PublicListShare,
  useSavedPlacesStore,
  useSidebarStore,
} from "@openmapx/core";
import { savedImportSchema } from "@openmapx/core/saved-places-sdk";
import { en } from "@openmapx/i18n";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, expect, it, vi } from "vitest";
import { waitForRetry } from "@/lib/savedPlacesImport/waitForRetry";
import { nth } from "@/test";

const router = { push: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const state = vi.hoisted(() => ({
  user: null as { id: string } | null,
  save: vi.fn(),
  finish: vi.fn(),
  options: vi.fn(),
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
  useImportPlaces: (options: unknown) => {
    state.options(options);
    return {
      runBatches: (run: (send: (input: unknown) => Promise<unknown>) => Promise<unknown>) =>
        run(
          (input) =>
            new Promise((onSuccess, onError) => {
              state.save(input, { onSuccess, onError });
            }),
        ).finally(state.finish),
      isPending: false,
      isSuccess: state.saved,
    };
  },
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
  const view = render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <SaveListCopyButton share={share} token={TOKEN} />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: en.share.saveCopy }));
  return view;
};

beforeEach(() => {
  Object.assign(state, { user: { id: "me" }, saved: false, listsLoading: false });
  vi.clearAllMocks();
  useSavedPlacesStore.getState().clearSelectedList();
  useSidebarStore.getState().closeAll();
});

it("saves the places with their identities and credits, then opens the new list", async () => {
  press("Lisbon");
  const [{ signal, ...input }, callbacks] = nth(state.save.mock.calls, 0);
  expect(state.options).toHaveBeenCalledWith(expect.objectContaining({ waitForRetry }));
  expect(signal.aborted).toBe(false);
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
  await act(async () => callbacks.onSuccess({ listId: "copy" }));
  expect(state.refetchLists).toHaveBeenCalledTimes(1);
  expect(router.push).not.toHaveBeenCalled();
  await act(async () => refetched.resolve());
  expect(useSavedPlacesStore.getState().selectedListId).toBe("copy");
  expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.SAVED);
  expect(router.push).toHaveBeenCalledWith("/");
});

const listId = "0193e4a0-0000-7000-8000-000000000001";

function startLargeCopy() {
  const credit = { ...receipt, attributionText: "è".repeat(30000) };
  const places = Array.from({ length: 150 }, (_, i) => ({
    name: `Place ${i}`,
    lat: 52,
    lng: 13,
    fieldContributors: { name: [credit] },
  }));
  const share: PublicListShare = {
    type: "list",
    mode: "snapshot",
    name: "Trip",
    icon: null,
    places,
  };
  const view = render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <SaveListCopyButton share={share} token={TOKEN} />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: en.share.saveCopy }));
  return { places, view };
}

it("copies a large list in bounded requests and retries a failed remainder in the same list", async () => {
  const { places } = startLargeCopy();
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
  const [first, saved] = nth(state.save.mock.calls, 0);
  expect(first.target).toEqual({ name: "Trip" });
  expect(bytes(first)).toBeLessThanOrEqual(8 * 1024 * 1024);
  expect(first.places.length).toBeGreaterThan(0);
  expect(first.places.length).toBeLessThan(places.length);
  await act(async () => saved.onSuccess({ listId }));
  expect(state.finish).not.toHaveBeenCalled();
  expect(state.refetchLists).not.toHaveBeenCalled();
  expect(router.push).not.toHaveBeenCalled();

  const [second, next] = nth(state.save.mock.calls, 1);
  expect(second.target).toEqual({ listId });
  expect(bytes(second)).toBeLessThanOrEqual(8 * 1024 * 1024);
  expect([...first.places, ...second.places]).toEqual(places);
  await act(async () => next.onError(new Error("offline")));
  expect(state.finish).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: en.share.resumeCopy }));
  const [retried, retry] = nth(state.save.mock.calls, 2);
  expect(retried).toEqual({ ...second, signal: expect.any(AbortSignal) });
  expect(retried.signal).not.toBe(second.signal);
  await act(async () => retry.onSuccess({ listId }));
  expect(state.finish).toHaveBeenCalledTimes(2);
  expect(state.refetchLists).toHaveBeenCalledTimes(1);
  expect(useSavedPlacesStore.getState().selectedListId).toBe(listId);
  expect(router.push).toHaveBeenCalledExactlyOnceWith("/");
});

it("finishes a partial copy without starting more batches after unmount", async () => {
  const { view } = startLargeCopy();
  view.unmount();
  expect(nth(state.save.mock.calls, 0)[0].signal.aborted).toBe(true);
  await act(async () => nth(state.save.mock.calls, 0)[1].onSuccess({ listId }));
  expect(state.finish).toHaveBeenCalledTimes(1);
  expect(state.save).toHaveBeenCalledTimes(1);
  expect(state.refetchLists).not.toHaveBeenCalled();
  expect(router.push).not.toHaveBeenCalled();
});

it("offers a fresh copy if the partial list was deleted before resuming", async () => {
  startLargeCopy();
  await act(async () => nth(state.save.mock.calls, 0)[1].onSuccess({ listId }));
  await act(async () => nth(state.save.mock.calls, 1)[1].onError(new Error("offline")));
  fireEvent.click(screen.getByRole("button", { name: en.share.resumeCopy }));
  await act(async () =>
    nth(state.save.mock.calls, 2)[1].onError(
      new ApiClientError(404, { error: "List not found" }, null),
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: en.share.saveCopy }));
  expect(nth(state.save.mock.calls, 3)[0]).toEqual({
    ...nth(state.save.mock.calls, 0)[0],
    signal: expect.any(AbortSignal),
  });
});

it("does not navigate away from another page if the lists finish refreshing after unmount", async () => {
  const refreshed = Promise.withResolvers<void>();
  state.refetchLists.mockReturnValue(refreshed.promise);
  const view = press("Lisbon");
  const [, callbacks] = nth(state.save.mock.calls, 0);
  await act(async () => callbacks.onSuccess({ listId: "copy" }));
  expect(state.refetchLists).toHaveBeenCalledTimes(1);
  view.unmount();
  await act(async () => refreshed.resolve());
  expect(router.push).not.toHaveBeenCalled();
  expect(useSavedPlacesStore.getState().selectedListId).toBeNull();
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
