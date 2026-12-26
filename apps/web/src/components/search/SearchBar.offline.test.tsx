import "fake-indexeddb/auto";
import {
  configureStorage,
  PANEL,
  useDirectionsStore,
  usePlaceStore,
  useSearchStore,
  useSettingsStore,
  useSidebarStore,
} from "@openmapx/core";
import { IntegrationRegistry } from "@openmapx/integration-framework";
import { IntegrationRegistryContext } from "@openmapx/integration-framework/react";
import { onlineManager, type QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "@/lib/appQueryClient";
import { IntegrationDisclosuresProvider } from "@/lib/integrationDisclosuresContext";
import { OFFLINE_PACKAGE_CHANGED_EVENT } from "@/lib/offlineAreas/packageDownload";
import type { OfflinePackageResolver } from "@/lib/offlineAreas/packageResolver";
import { type DownloadedArea, downloadedAreas } from "@/lib/offlineSearch/mapTile.fixtures";
import { localStorageAdapter } from "@/lib/storage";
import { useRecentSearchStore } from "@/stores/recentSearchStore";
import { useStopSearchStore } from "@/stores/stopSearchStore";
import {
  act,
  cleanup,
  createFakeMap,
  createQueryWrapper,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/test";
import { SearchBar } from "./SearchBar";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("../../../../../packages/core/src/auth/useSession", () => ({
  useSession: () => ({ data: null, isPending: false, error: null }),
}));
vi.mock("@mui/material/useMediaQuery", () => ({ default: () => false }));
vi.mock("./VoiceSearchButton", () => ({ VoiceSearchButton: () => null }));
vi.mock("@/components/auth/AccountAvatarButton", () => ({ AccountAvatarButton: () => null }));

const fakeMap = createFakeMap();
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({
    mapRef: { current: fakeMap.map },
    mapReady: true,
    styleVersion: 0,
    flyTo: vi.fn(),
    fitBounds: vi.fn(),
  }),
}));
const launchTextSearch = vi.fn();
vi.mock("@/lib/launchExplore", () => ({
  launchTextSearch: (...a: unknown[]) => launchTextSearch(...a),
}));

const device = vi.hoisted(() => ({
  resolver: undefined as OfflinePackageResolver | undefined,
  isStored: async (_packageId: string) => false,
}));
vi.mock("@/lib/offlineAreas/runtime", () => ({
  ensureOfflinePackageRuntime: async () => device.resolver,
}));
vi.mock("@/lib/offlineAreas/packageStorage", () => ({
  createOfflinePackageStorage: () => ({
    get: async (id: string) => ((await device.isStored(id)) ? { status: "ready" } : undefined),
  }),
}));

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;

const BERLIN: DownloadedArea = {
  id: "berlin",
  bbox: { west: 13.38, south: 52.51, east: 13.41, north: 52.53 },
  layers: {
    place: [{ id: 11, tags: { name: "Berlin", class: "city" }, at: [13.395, 52.517] }],
    poi: [
      { id: 21, tags: { name: "Museum Mitte", class: "museum" }, at: [13.396, 52.518] },
      { id: 31, tags: { name: "Museumsshop", class: "shop" }, at: [13.409, 52.528] },
    ],
    transportation_name: [
      {
        tags: { name: "Torstraße", class: "minor" },
        at: [
          [13.39, 52.52],
          [13.396, 52.52],
        ],
      },
    ],
    housenumber: [{ id: 992, tags: { housenumber: "125" }, at: [13.393, 52.5201] }],
  },
};

/** Puts areas on this device. Removing one from the list deletes it as another tab does. */
function download(areas: DownloadedArea[]) {
  const { resolver, isStored } = downloadedAreas(areas);
  const known = resolver.compatiblePackageIds();
  resolver.compatiblePackageIds = () => known;
  Object.assign(device, { resolver, isStored });
  return resolver;
}

function connection(online: boolean) {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(online);
  act(() => {
    window.dispatchEvent(new Event(online ? "online" : "offline"));
    // It misses the event while nothing is rendered.
    onlineManager.setOnline(online);
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", async () => {
    throw new TypeError("Failed to fetch");
  });
  device.resolver = undefined;
  launchTextSearch.mockReset();
  fakeMap.state.center = { lng: 13.395, lat: 52.518 };
  fakeMap.state.zoom = 14;
  localStorage.clear();
  configureStorage(localStorageAdapter);
  useSearchStore.getState().reset();
  usePlaceStore.setState({ selectedPlace: null });
  useSidebarStore.setState({ activeSidebarId: null });
  useSettingsStore.setState({ aiSearchEnabled: true });
  useRecentSearchStore.getState().clear();
  useStopSearchStore.getState().close();
  useDirectionsStore.getState().close();
});
afterEach(() => {
  // Requests that wait for the connection must not start again without the stubs.
  cleanup();
  connection(true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function search(text: string, client?: QueryClient) {
  render(
    <IntegrationRegistryContext.Provider value={new IntegrationRegistry([])}>
      <IntegrationDisclosuresProvider value={[]}>
        <SearchBar />
      </IntegrationDisclosuresProvider>
    </IntegrationRegistryContext.Provider>,
    { wrapper: createQueryWrapper(client) },
  );
  const input = screen.getByRole("combobox");
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: text } });
  return input;
}
const options = () => screen.findAllByRole("option");
const pressEnter = (input: HTMLElement) =>
  fireEvent.submit(input.closest("form") as HTMLFormElement);
/** Enter must only highlight the row, and later than any opening. */
async function expectChoice(label: string) {
  await waitFor(
    () => expect(screen.getByRole("option", { selected: true })).toHaveTextContent(label),
    { timeout: 5_000 },
  );
  expect(usePlaceStore.getState().selectedPlace).toBeNull();
}
const suggestions = (url: RequestInfo | URL) =>
  String(url instanceof Request ? url.url : url).includes("/search-suggestions/search");

describe("search without a connection", () => {
  it("lists places from the downloaded areas, with their credits, and opens one", async () => {
    download([BERLIN]);
    connection(false);
    search("museum");

    const rows = await options();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Museum Mitte");
    expect(rows[1]).toHaveTextContent("Museumsshop");
    expect(await screen.findByText("search.offlineAreasSearched")).toBeInTheDocument();
    expect(screen.getByText("Map data of the town")).toBeInTheDocument();

    fireEvent.click(rows[0] as HTMLElement);
    expect(usePlaceStore.getState().selectedPlace).toMatchObject({
      id: "osm:node/2",
      name: "Museum Mitte",
    });
    expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.PLACE);
  });

  it("says that nothing matches, and Enter starts no search of the server", async () => {
    download([BERLIN]);
    connection(false);
    const input = search("bahnhof");

    expect(await screen.findByText("search.offlineNoResults")).toBeInTheDocument();
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(launchTextSearch).not.toHaveBeenCalled();
    expect(screen.getByText("search.offlineNoResults")).toBeInTheDocument();
  });

  it("highlights the best row on Enter when the text could mean several", async () => {
    download([BERLIN]);
    connection(false);
    const input = search("museum");
    await options();
    await screen.findByText("search.offlineAreasSearched");

    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await waitFor(() =>
      expect(screen.getAllByRole("option")[0]).toHaveAttribute("aria-selected", "true"),
    );
    expect(launchTextSearch).not.toHaveBeenCalled();
  });

  it("tells how to search offline when no area is downloaded", async () => {
    connection(false);
    search("museum");
    expect(await screen.findByText("search.offlineNoAreas")).toBeInTheDocument();
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
  });

  it("uses the downloaded areas when the server does not answer", async () => {
    download([BERLIN]);
    connection(true);
    search("museum");
    expect(
      await screen.findByText("search.offlineAreasSearched", undefined, { timeout: 5_000 }),
    ).toBeInTheDocument();
    expect(await options()).toHaveLength(2);
  });

  it("drops the rows of an earlier text that the new one does not continue", async () => {
    download([BERLIN]);
    connection(false);
    const input = search("museum");
    await options();
    await screen.findByText("search.offlineAreasSearched");

    fireEvent.change(input, { target: { value: "berlin" } });
    // At once: a click must not open a place of the text before.
    expect(screen.queryByText("Museum Mitte")).not.toBeInTheDocument();
    const [town] = await options();
    expect(town).toHaveTextContent("Berlin");
  });

  it("answers on its own when the connection goes while the server's rows show", async () => {
    download([BERLIN]);
    connection(true);
    const online = { id: "osm:node/9", type: "poi", label: "Museum online", coordinates: [13, 52] };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (!suggestions(input)) throw new TypeError("Failed to fetch");
      return Response.json({ suggestions: [online], partial: false });
    });
    const input = search("mus");
    const listbox = await screen.findByRole("listbox");
    await waitFor(() => expect(listbox).toHaveTextContent("Museum online"));

    connection(false);
    fireEvent.change(input, { target: { value: "museumsshop" } });
    await waitFor(() => expect(screen.getByRole("listbox")).toHaveTextContent("Museumsshop"));
    expect(screen.getByText("search.offlineAreasSearched")).toBeInTheDocument();
    expect(screen.getByRole("listbox")).not.toHaveTextContent("Museum online");
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await waitFor(() =>
      expect(usePlaceStore.getState().selectedPlace).toMatchObject({ name: "Museumsshop" }),
    );
  });

  it("does not wait for the server again at the next letter", async () => {
    download([BERLIN]);
    connection(true);
    const input = search("museum");
    await screen.findByText("search.offlineAreasSearched", undefined, { timeout: 5_000 });

    vi.stubGlobal("fetch", () => new Promise(() => {}));
    fireEvent.change(input, { target: { value: "museums" } });
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    expect(screen.getByRole("option")).toHaveTextContent("Museumsshop");
  });

  it("keeps its rows after reconnecting until the server answers", async () => {
    download([BERLIN]);
    connection(false);
    const input = search("museumsshop");
    await options();
    await screen.findByText("search.offlineAreasSearched");

    let answer: ((response: Response) => void) | undefined;
    vi.stubGlobal("fetch", (url: RequestInfo | URL) =>
      suggestions(url)
        ? new Promise<Response>((resolve) => {
            answer = resolve;
          })
        : new Promise(() => {}),
    );
    connection(true);
    await waitFor(() => expect(answer).toBeDefined());
    expect(screen.getByRole("option")).toHaveTextContent("Museumsshop");

    const online = { id: "osm:node/9", type: "poi", label: "Museumsshop online" };
    answer?.(Response.json({ suggestions: [online], partial: false }));
    await waitFor(() =>
      expect(screen.getByRole("listbox")).toHaveTextContent("Museumsshop online"),
    );
    expect(screen.queryByText("search.offlineAreasSearched")).not.toBeInTheDocument();
    expect(input).toHaveValue("museumsshop");
  });

  it("opens its row on Enter while the returning connection is tried", async () => {
    download([BERLIN]);
    connection(false);
    const input = search("museumsshop");
    await screen.findByText("search.offlineAreasSearched");
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    connection(true);

    pressEnter(input);
    await waitFor(() =>
      expect(usePlaceStore.getState().selectedPlace).toMatchObject({ name: "Museumsshop" }),
    );
    expect(launchTextSearch).not.toHaveBeenCalled();
  });

  it("opens nothing by itself while another area is still read", async () => {
    const { openReader } = download([BERLIN, { ...BERLIN, id: "hamburg" }]);
    let read = () => {};
    const held = new Promise<void>((resolve) => {
      read = resolve;
    });
    if (device.resolver)
      device.resolver.openReader = async (id) => {
        if (id === "hamburg") await held;
        return openReader(id);
      };
    connection(false);
    const input = search("museumsshop");
    const [row] = await options();

    pressEnter(input);
    await waitFor(() => expect(row).toHaveAttribute("aria-selected", "true"), { timeout: 5_000 });
    expect(usePlaceStore.getState().selectedPlace).toBeNull();
    read();
  });

  it("asks for a choice when the text is more than the address", async () => {
    download([BERLIN]);
    connection(false);
    const input = search("Torstraße 125/");
    pressEnter(input);
    await expectChoice("Torstraße 125");

    fireEvent.change(input, { target: { value: "Torstraße 125 Berlin" } });
    pressEnter(input);
    await waitFor(() =>
      expect(usePlaceStore.getState().selectedPlace).toMatchObject({ id: "osm:way/99" }),
    );
  });

  it("opens no row of an earlier search while the server answers a new one", async () => {
    download([BERLIN]);
    connection(false);
    const input = search("museum");
    await screen.findByText("search.offlineAreasSearched");
    fireEvent.change(input, { target: { value: "" } });
    act(() => useSearchStore.getState().setIsFocused(false));

    vi.stubGlobal("fetch", () => new Promise(() => {}));
    connection(true);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "museumsshop" } });
    pressEnter(input);
    await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
    expect(usePlaceStore.getState().selectedPlace).toBeNull();
    expect(screen.queryByText("search.offlineAreasSearched")).not.toBeInTheDocument();
  });

  it("keeps its rows when the server reached too few sources to find anything", async () => {
    download([BERLIN]);
    connection(false);
    const input = search("museumsshop");
    await screen.findByText("search.offlineAreasSearched");

    let partial = true;
    const asked = vi.fn();
    vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
      if (!suggestions(url)) throw new TypeError("Failed to fetch");
      asked();
      return Response.json({ suggestions: [], partial });
    });
    connection(true);
    await waitFor(() => expect(asked).toHaveBeenCalled());
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByRole("option")).toHaveTextContent("Museumsshop");
    expect(screen.getByText("search.offlineAreasSearched")).toBeInTheDocument();

    // Only a complete answer says that there is nothing.
    partial = false;
    fireEvent.change(input, { target: { value: "museumssho" } });
    await waitFor(() =>
      expect(screen.queryByText("search.offlineAreasSearched")).not.toBeInTheDocument(),
    );
  });

  it.each([
    ["the window gets the focus back", () => fireEvent(window, new Event("focus"))],
    ["this window hears of it", () => fireEvent(window, new Event(OFFLINE_PACKAGE_CHANGED_EVENT))],
    ["the tab is shown again", () => fireEvent(window, new Event("visibilitychange"))],
    [
      "the search is closed and opened again",
      (input: HTMLElement) => {
        fireEvent.keyDown(input, { key: "Escape" });
        fireEvent.keyDown(input, { key: "ArrowDown" });
      },
    ],
  ])("forgets the places of a removed area once %s", async (_, visit) => {
    const areas = [BERLIN, { ...BERLIN, id: "kept", layers: { place: BERLIN.layers.place ?? [] } }];
    download(areas);
    connection(false);
    // With the app's own client, which otherwise takes an answer for fresh for a while.
    const input = search("museumsshop", createAppQueryClient());
    await screen.findByText("search.offlineAreasSearched");
    expect(await options()).toHaveLength(1);
    fireEvent.keyDown(input, { key: "ArrowDown" });

    areas.shift();
    visit(input);
    // Not even for a moment, in which it could be opened.
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
    pressEnter(input);
    expect(await screen.findByText("search.offlineNoResults")).toBeInTheDocument();
    expect(usePlaceStore.getState().selectedPlace).toBeNull();
  });

  it("reports an area it cannot read, and opens nothing by itself then", async () => {
    const resolver = download([BERLIN, { ...BERLIN, id: "damaged" }]);
    const { openReader } = resolver;
    resolver.openReader = async (id) => {
      if (id === "damaged") throw new Error("archive is damaged");
      return openReader(id);
    };
    connection(false);
    const input = search("museumsshop");
    expect(await screen.findByText("search.offlineAreasIncomplete")).toBeInTheDocument();
    pressEnter(input);
    await expectChoice("Museumsshop");
  });

  it.each(["at once", "after the rows are there"])(
    "fills a trip stop only with an address that was typed in full (Enter %s)",
    async (when) => {
      download([BERLIN]);
      connection(false);
      const onPick = vi.fn();
      act(() => {
        useDirectionsStore.getState().open();
        useStopSearchStore.getState().open({ initialQuery: "", placeholder: "", onPick });
      });
      const type = async (text: string) => {
        fireEvent.change(input, { target: { value: text } });
        if (when !== "at once") {
          await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
          await screen.findByText("search.offlineAreasSearched");
        }
        pressEnter(input);
      };
      const input = search("");
      await type("tors 125");
      await expectChoice("Torstraße 125");
      expect(onPick).not.toHaveBeenCalled();

      await type("Torstraße 125");
      await waitFor(() =>
        expect(onPick).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ label: "Torstraße 125" }),
        ),
      );
    },
  );
});
