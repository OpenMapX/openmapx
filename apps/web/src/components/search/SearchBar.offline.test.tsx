import "fake-indexeddb/auto";
import {
  configureStorage,
  PANEL,
  usePlaceStore,
  useSearchStore,
  useSettingsStore,
  useSidebarStore,
} from "@openmapx/core";
import { IntegrationRegistry } from "@openmapx/integration-framework";
import { IntegrationRegistryContext } from "@openmapx/integration-framework/react";
import { onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IntegrationDisclosuresProvider } from "@/lib/integrationDisclosuresContext";
import type { OfflinePackageResolver } from "@/lib/offlineAreas/packageResolver";
import { type DownloadedArea, downloadedAreas } from "@/lib/offlineSearch/mapTile.fixtures";
import { localStorageAdapter } from "@/lib/storage";
import { useRecentSearchStore } from "@/stores/recentSearchStore";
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

const device = vi.hoisted(() => ({ resolver: undefined as OfflinePackageResolver | undefined }));
vi.mock("@/lib/offlineAreas/runtime", () => ({
  ensureOfflinePackageRuntime: async () => device.resolver,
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
  },
};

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
});
afterEach(() => {
  // Requests that wait for the connection must not start again without the stubs.
  cleanup();
  connection(true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function search(text: string) {
  render(
    <IntegrationRegistryContext.Provider value={new IntegrationRegistry([])}>
      <IntegrationDisclosuresProvider value={[]}>
        <SearchBar />
      </IntegrationDisclosuresProvider>
    </IntegrationRegistryContext.Provider>,
    { wrapper: createQueryWrapper() },
  );
  const input = screen.getByRole("combobox");
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: text } });
  return input;
}
const options = () => screen.findAllByRole("option");

describe("search without a connection", () => {
  it("lists places from the downloaded areas, with their credits, and opens one", async () => {
    device.resolver = downloadedAreas([BERLIN]).resolver as OfflinePackageResolver;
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
    device.resolver = downloadedAreas([BERLIN]).resolver as OfflinePackageResolver;
    connection(false);
    const input = search("bahnhof");

    expect(await screen.findByText("search.offlineNoResults")).toBeInTheDocument();
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(launchTextSearch).not.toHaveBeenCalled();
    expect(screen.getByText("search.offlineNoResults")).toBeInTheDocument();
  });

  it("highlights the best row on Enter when the text could mean several", async () => {
    device.resolver = downloadedAreas([BERLIN]).resolver as OfflinePackageResolver;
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
    device.resolver = downloadedAreas([BERLIN]).resolver as OfflinePackageResolver;
    connection(true);
    search("museum");
    expect(
      await screen.findByText("search.offlineAreasSearched", undefined, { timeout: 5_000 }),
    ).toBeInTheDocument();
    expect(await options()).toHaveLength(2);
  });

  it("drops the rows of an earlier text that the new one does not continue", async () => {
    device.resolver = downloadedAreas([BERLIN]).resolver as OfflinePackageResolver;
    connection(false);
    const input = search("museum");
    await options();
    await screen.findByText("search.offlineAreasSearched");

    fireEvent.change(input, { target: { value: "berlin" } });
    await waitFor(() => expect(screen.queryByText("Museum Mitte")).not.toBeInTheDocument());
    const [town] = await options();
    expect(town).toHaveTextContent("Berlin");
  });

  it("answers on its own when the connection goes while the server's rows show", async () => {
    device.resolver = downloadedAreas([BERLIN]).resolver as OfflinePackageResolver;
    connection(true);
    const online = { id: "osm:node/9", type: "poi", label: "Museum online", coordinates: [13, 52] };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (
        !String(input instanceof Request ? input.url : input).includes("/search-suggestions/search")
      )
        throw new TypeError("Failed to fetch");
      return Response.json({ suggestions: [online], partial: false });
    });
    const input = search("mus");
    const listbox = await screen.findByRole("listbox");
    await waitFor(() => expect(listbox).toHaveTextContent("Museum online"));

    connection(false);
    fireEvent.change(input, { target: { value: "museumsshop" } });
    await screen.findByText("search.offlineAreasSearched");
    expect(screen.getByRole("listbox")).not.toHaveTextContent("Museum online");
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await waitFor(() =>
      expect(usePlaceStore.getState().selectedPlace).toMatchObject({ name: "Museumsshop" }),
    );
  });

  it("does not wait for the server again at the next letter", async () => {
    device.resolver = downloadedAreas([BERLIN]).resolver as OfflinePackageResolver;
    connection(true);
    const input = search("museum");
    await screen.findByText("search.offlineAreasSearched", undefined, { timeout: 5_000 });

    vi.stubGlobal("fetch", () => new Promise(() => {}));
    fireEvent.change(input, { target: { value: "museums" } });
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    expect(screen.getByRole("option")).toHaveTextContent("Museumsshop");
  });

  it("reports an area it cannot read", async () => {
    const { resolver } = downloadedAreas([{ ...BERLIN, id: "damaged" }]);
    resolver.openReader = async () => {
      throw new Error("archive is damaged");
    };
    device.resolver = resolver as OfflinePackageResolver;
    connection(false);
    search("museum");
    expect(await screen.findByText("search.offlineAreasIncomplete")).toBeInTheDocument();
  });
});
