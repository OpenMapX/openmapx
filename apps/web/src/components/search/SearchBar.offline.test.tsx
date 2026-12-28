import "fake-indexeddb/auto";
import {
  configureStorage,
  PANEL,
  type Place,
  useCategorySearchStore,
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
  refresh: vi.fn(async () => {}),
}));
vi.mock("@/lib/offlineAreas/runtime", () => ({
  refreshOfflinePackageRuntime: device.refresh,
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
      { id: 21, tags: { name: "Rathaus Mitte", class: "town_hall" }, at: [13.396, 52.518] },
      { id: 31, tags: { name: "Rathausshop", class: "shop" }, at: [13.409, 52.528] },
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
  useCategorySearchStore.getState().clearCategory();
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
    search("rathaus");

    const rows = await options();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Rathaus Mitte");
    expect(rows[1]).toHaveTextContent("Rathausshop");
    expect(await screen.findByText("search.offlineAreasSearched")).toBeInTheDocument();
    expect(screen.getByText("Map data of the town")).toBeInTheDocument();

    fireEvent.click(rows[0] as HTMLElement);
    expect(usePlaceStore.getState().selectedPlace).toMatchObject({
      id: "osm:node/2",
      name: "Rathaus Mitte",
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
    const input = search("rathaus");
    await options();
    await screen.findByText("search.offlineAreasSearched");

    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await waitFor(() =>
      expect(screen.getAllByRole("option")[0]).toHaveAttribute("aria-selected", "true"),
    );
    expect(launchTextSearch).not.toHaveBeenCalled();
  });

  it("offers the categories that the downloaded maps show, and Enter opens one", async () => {
    download([BERLIN]);
    connection(false);
    const input = search("beaches");
    expect(await screen.findByText("search.offlineNoResults")).toBeInTheDocument();
    expect(screen.queryByRole("option")).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "cafes" } });
    expect(await screen.findByRole("option")).toHaveTextContent("category.names.cafes");
    await screen.findByText("search.offlineAreasSearched");
    pressEnter(input);
    await waitFor(() => expect(useCategorySearchStore.getState().activeCategory).toBe("cafes"));
  });

  it("offers the same categories around a place, and Enter highlights the first", async () => {
    download([BERLIN]);
    connection(false);
    useCategorySearchStore.setState({
      anchor: { id: "p1", name: "Alexanderplatz", coordinates: [13.41, 52.52] } as Place,
      exploreBoxOpen: false,
    });
    const input = search("ev_charging");
    // The typed text itself is something only the server can look for.
    expect(await options()).toHaveLength(1);
    pressEnter(input);
    await expectChoice("category.names.ev_charging");
    fireEvent.change(input, { target: { value: "beaches" } });
    await waitFor(() => expect(screen.queryByRole("option")).not.toBeInTheDocument());
  });

  it("tells how to search offline when no area is downloaded", async () => {
    connection(false);
    search("rathaus");
    expect(await screen.findByText("search.offlineNoAreas")).toBeInTheDocument();
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
  });

  it("uses the downloaded areas when the server does not answer", async () => {
    download([BERLIN]);
    connection(true);
    search("rathaus");
    expect(
      await screen.findByText("search.offlineAreasSearched", undefined, { timeout: 5_000 }),
    ).toBeInTheDocument();
    expect(await options()).toHaveLength(2);
  });

  it("drops the rows of an earlier text that the new one does not continue", async () => {
    download([BERLIN]);
    connection(false);
    const input = search("rathaus");
    await options();
    await screen.findByText("search.offlineAreasSearched");

    fireEvent.change(input, { target: { value: "berlin" } });
    // At once: a click must not open a place of the text before.
    expect(screen.queryByText("Rathaus Mitte")).not.toBeInTheDocument();
    const [town] = await options();
    expect(town).toHaveTextContent("Berlin");
  });

  it("answers on its own when the connection goes while the server's rows show", async () => {
    download([BERLIN]);
    connection(true);
    const online = {
      id: "osm:node/9",
      type: "poi",
      label: "Rathaus online",
      coordinates: [13, 52],
    };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (!suggestions(input)) throw new TypeError("Failed to fetch");
      return Response.json({ suggestions: [online], partial: false });
    });
    const input = search("rat");
    await waitFor(() => expect(screen.getByRole("listbox")).toHaveTextContent("Rathaus online"));

    connection(false);
    fireEvent.change(input, { target: { value: "rathausshop" } });
    await waitFor(() => expect(screen.getByRole("listbox")).toHaveTextContent("Rathausshop"));
    expect(screen.getByText("search.offlineAreasSearched")).toBeInTheDocument();
    expect(screen.getByRole("listbox")).not.toHaveTextContent("Rathaus online");
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await waitFor(() =>
      expect(usePlaceStore.getState().selectedPlace).toMatchObject({ name: "Rathausshop" }),
    );
  });

  it("does not wait for the server again at the next letter", async () => {
    download([BERLIN]);
    connection(true);
    const input = search("rathaus");
    await screen.findByText("search.offlineAreasSearched", undefined, { timeout: 5_000 });

    vi.stubGlobal("fetch", () => new Promise(() => {}));
    fireEvent.change(input, { target: { value: "rathauss" } });
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    expect(screen.getByRole("option")).toHaveTextContent("Rathausshop");
  });

  it("keeps its rows after reconnecting until the server answers", async () => {
    download([BERLIN]);
    connection(false);
    const input = search("rathausshop");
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
    expect(screen.getByRole("option")).toHaveTextContent("Rathausshop");

    const online = { id: "osm:node/9", type: "poi", label: "Rathausshop online" };
    answer?.(Response.json({ suggestions: [online], partial: false }));
    await waitFor(() =>
      expect(screen.getByRole("listbox")).toHaveTextContent("Rathausshop online"),
    );
    expect(screen.queryByText("search.offlineAreasSearched")).not.toBeInTheDocument();
    expect(input).toHaveValue("rathausshop");
  });

  it("opens its row on Enter while the returning connection is tried", async () => {
    download([BERLIN]);
    connection(false);
    const input = search("rathausshop");
    await screen.findByText("search.offlineAreasSearched");
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    connection(true);

    pressEnter(input);
    await waitFor(() =>
      expect(usePlaceStore.getState().selectedPlace).toMatchObject({ name: "Rathausshop" }),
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
    const input = search("rathausshop");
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
    const input = search("rathaus");
    await screen.findByText("search.offlineAreasSearched");
    fireEvent.change(input, { target: { value: "" } });
    act(() => useSearchStore.getState().setIsFocused(false));

    vi.stubGlobal("fetch", () => new Promise(() => {}));
    connection(true);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "rathausshop" } });
    pressEnter(input);
    await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
    expect(usePlaceStore.getState().selectedPlace).toBeNull();
    expect(screen.queryByText("search.offlineAreasSearched")).not.toBeInTheDocument();
  });

  it("keeps its rows when the server reached too few sources to find anything", async () => {
    download([BERLIN]);
    connection(false);
    const input = search("rathausshop");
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
    expect(screen.getByRole("option")).toHaveTextContent("Rathausshop");
    expect(screen.getByText("search.offlineAreasSearched")).toBeInTheDocument();

    // Only a complete answer says that there is nothing.
    partial = false;
    fireEvent.change(input, { target: { value: "rathaussho" } });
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
    const input = search("rathausshop", createAppQueryClient());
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

  it("waits for the device to report new areas before treating a repeated search as complete", async () => {
    const resolver = download([
      BERLIN,
      {
        ...BERLIN,
        id: "new",
        layers: {
          poi: [{ id: 871, tags: { name: "Rathausshop", class: "shop" }, at: [13.405, 52.516] }],
        },
      },
    ]);
    resolver.compatiblePackageIds = () => ["berlin"];
    connection(false);
    const client = createAppQueryClient();
    const input = search("rathausshop", client);
    await screen.findByText("search.offlineAreasSearched");
    expect(await options()).toHaveLength(1);

    const refresh = Promise.withResolvers<void>();
    device.refresh.mockImplementationOnce(() => refresh.promise);
    fireEvent(window, new Event("focus"));
    try {
      await waitFor(() => expect(client.isFetching({ queryKey: ["offline-suggestions"] })).toBe(0));
      expect(screen.queryByRole("option")).not.toBeInTheDocument();
      expect(screen.queryByText("search.offlineAreasSearched")).not.toBeInTheDocument();
      pressEnter(input);
      expect(usePlaceStore.getState().selectedPlace).toBeNull();
    } finally {
      resolver.compatiblePackageIds = () => ["berlin", "new"];
      refresh.resolve();
    }

    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    await expectChoice("Rathausshop");
  });

  it("reports an area it cannot read, and opens nothing by itself then", async () => {
    const resolver = download([BERLIN, { ...BERLIN, id: "damaged" }]);
    const { openReader } = resolver;
    resolver.openReader = async (id) => {
      if (id === "damaged") throw new Error("archive is damaged");
      return openReader(id);
    };
    connection(false);
    const input = search("rathausshop");
    expect(await screen.findByText("search.offlineAreasIncomplete")).toBeInTheDocument();
    pressEnter(input);
    await expectChoice("Rathausshop");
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
