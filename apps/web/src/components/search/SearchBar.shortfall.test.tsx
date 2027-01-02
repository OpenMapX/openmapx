import {
  configureStorage,
  useCategorySearchStore,
  useDirectionsStore,
  useSearchStore,
  useSettingsStore,
} from "@openmapx/core";
import { IntegrationRegistry } from "@openmapx/integration-framework";
import { IntegrationRegistryContext } from "@openmapx/integration-framework/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IntegrationDisclosuresProvider } from "@/lib/integrationDisclosuresContext";
import { localStorageAdapter } from "@/lib/storage";
import { useRecentSearchStore } from "@/stores/recentSearchStore";
import { useStopSearchStore } from "@/stores/stopSearchStore";
import {
  act,
  cleanup,
  createFakeMap,
  createQueryWrapper,
  createTestQueryClient,
  fireEvent,
  render,
  screen,
} from "@/test";
import { SearchBar } from "./SearchBar";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("../../../../../packages/core/src/auth/useSession", () => ({
  useSession: () => ({ data: null, isPending: false, error: null }),
}));
vi.mock("@mui/material/useMediaQuery", () => ({ default: () => false }));
vi.mock("./VoiceSearchButton", () => ({ VoiceSearchButton: () => null }));
vi.mock("@/components/auth/AccountAvatarButton", () => ({ AccountAvatarButton: () => null }));
vi.mock("@/lib/offlineAreas/runtime", () => ({
  refreshOfflinePackageRuntime: async () => {},
  ensureOfflinePackageRuntime: async () => undefined,
}));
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

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;

const FAILED = "search.suggestionsFailed";
const INCOMPLETE = "search.suggestionsIncomplete";
const NONE = "search.suggestionsNone";
const LEIPZIG = { id: "x", label: "Leipzig", type: "region", coordinates: [12.37, 51.34] };
const BRAND = { id: "b", label: "Leibniz", type: "brand" };
const complete = (...suggestions: object[]) =>
  Response.json({ suggestions, attributions: [], partial: false });
const partial = (...suggestions: object[]) =>
  Response.json({ suggestions, attributions: [], partial: true });
const refused = (status: number) => () => Response.json({ error: "no" }, { status });

/** What the server answers, by the text asked for. Anything else it is asked is not there. */
let answer: (text: string) => Response | Promise<Response>;
let places: () => Response | Promise<Response>;
/** The texts asked for, in order. */
let asked: string[];

beforeEach(() => {
  asked = [];
  places = refused(404);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), "http://localhost");
    if (/\/search-suggestions\/search|\/geocoding\/autocomplete/.test(url.pathname)) {
      const text = url.searchParams.get("q") ?? "";
      asked.push(text);
      return answer(text);
    }
    return /\/places\//.test(url.pathname) ? places() : refused(404)();
  });
  launchTextSearch.mockReset();
  fakeMap.state.center = { lng: 13.395, lat: 52.518 };
  fakeMap.state.zoom = 14;
  localStorage.clear();
  configureStorage(localStorageAdapter);
  useSearchStore.getState().reset();
  useSettingsStore.setState({ aiSearchEnabled: false });
  useRecentSearchStore.getState().clear();
  useStopSearchStore.getState().close();
  useDirectionsStore.getState().close();
  useCategorySearchStore.getState().clearCategory();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const onPick = vi.fn();
function search(text: string, { stop = false, client = createTestQueryClient() } = {}) {
  if (stop) {
    onPick.mockReset();
    useStopSearchStore.getState().open({ initialQuery: "", placeholder: "Stop", onPick });
  }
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
  type(input, text);
  return input;
}
const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });
const pressEnter = (input: HTMLElement) =>
  fireEvent.submit(input.closest("form") as HTMLFormElement);
const pause = (ms = 400) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const retry = () => screen.getByRole("button", { name: "common.retry" });

describe.each([
  ["the search box", false],
  ["a phone's search for a stop", true],
])("when %s finds no place", (_, stop) => {
  it.each([
    ["the server fails", refused(500)],
    ["the server is not ready", refused(503)],
    ["too many requests were sent", refused(429)],
    ["the server cannot be reached", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("says so if %s, and searches again on request", async (_case, failure) => {
    answer = failure;
    search("leipz", { stop });
    expect(await screen.findByRole("alert")).toHaveTextContent(FAILED);
    expect(screen.queryByText(NONE)).toBeNull();

    answer = () => complete(LEIPZIG);
    fireEvent.click(retry());
    expect(await screen.findByRole("option", { name: /Leipzig/ })).toBeInTheDocument();
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  it("does not take an answer without every source for no match", async () => {
    answer = () => partial();
    search("leipz", { stop });
    expect(await screen.findByText(INCOMPLETE)).toBeInTheDocument();

    answer = () => complete(LEIPZIG);
    fireEvent.click(retry());
    expect(await screen.findByRole("option", { name: /Leipzig/ })).toBeInTheDocument();
    expect(screen.queryByText(INCOMPLETE)).toBeNull();
  });

  it("says that nothing matches after a complete answer only", async () => {
    let respond = (_: Response) => {};
    answer = () => new Promise((resolve) => (respond = resolve));
    search("xqzv", { stop });
    await pause();
    expect(screen.queryByText(NONE)).toBeNull();

    respond(complete());
    expect(await screen.findByRole("status")).toHaveTextContent(NONE);
    expect(screen.queryByRole("button", { name: "common.retry" })).toBeNull();
  });

  it("keeps the failure while the next letter is searched for, and drops it with an answer", async () => {
    answer = refused(500);
    const input = search("leip", { stop });
    await screen.findByText(FAILED);

    let respond = (_: Response) => {};
    answer = () => new Promise((resolve) => (respond = resolve));
    type(input, "leipz");
    expect(screen.getByText(FAILED)).toBeInTheDocument();
    await pause();
    expect(asked.at(-1)).toBe("leipz");
    expect(screen.getByText(FAILED)).toBeInTheDocument();

    respond(complete(LEIPZIG));
    await screen.findByRole("option", { name: /Leipzig/ });
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  it("does not say that a shorter text matches nothing before it was searched for", async () => {
    answer = () => complete();
    const input = search("leipx", { stop });
    await screen.findByText(NONE);

    answer = () => new Promise(() => {});
    type(input, "leipxy");
    expect(screen.getByText(NONE)).toBeInTheDocument();
    type(input, "leip");
    expect(screen.queryByText(NONE)).toBeNull();
  });

  it("says nothing of it once the text is emptied", async () => {
    answer = refused(500);
    const input = search("leip", { stop });
    await screen.findByText(FAILED);
    type(input, "");
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  it.each([
    ["a town that is not found", "G98G+HV Nirgendwo", () => complete(), NONE],
    ["a town that cannot be looked up", "G98G+HV Berlin", refused(500), FAILED],
  ])("reports a plus code with %s", async (_case, text, respond, note) => {
    // The town alone comes from the geocoder, whose answer is a plain list.
    answer = (asking) => {
      const response = respond();
      return response.ok && !asking.includes("+") ? Response.json([]) : response;
    };
    search(text, { stop });
    expect(await screen.findByText(note)).toBeInTheDocument();
  });

  it.each([
    ["is not there", refused(404), NONE],
    ["cannot be looked up", refused(500), FAILED],
  ])("reports a linked map object that %s", async (_case, respond, note) => {
    places = respond;
    search("https://www.openstreetmap.org/node/123", { stop });
    expect(await screen.findByText(note)).toBeInTheDocument();
  });
});

describe("a search box that still has something to offer", () => {
  it("says that places may be missing when only a brand was found", async () => {
    answer = () => partial(BRAND);
    search("leib");
    expect(await screen.findByText(INCOMPLETE)).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Leibniz/ })).toBeInTheDocument();
  });

  it("says nothing of a missing source once places were found", async () => {
    answer = () => partial(LEIPZIG);
    search("leipz");
    await screen.findByRole("option", { name: /Leipzig/ });
    await pause();
    expect(screen.queryByText(INCOMPLETE)).toBeNull();
  });

  it("keeps a recent search on offer beside the failure", async () => {
    useRecentSearchStore.setState({ entries: ["leipziger allee"] });
    answer = refused(500);
    search("leipz");
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /leipziger allee/ })).toBeInTheDocument();
  });

  it("still searches the area on Enter after a failure", async () => {
    answer = refused(500);
    const input = search("leipz");
    await screen.findByText(FAILED);
    pressEnter(input);
    await pause();
    expect(launchTextSearch).toHaveBeenCalledWith(fakeMap.map, "leipz");
  });
});

describe("a server without a geocoder", () => {
  it("says that in a search for a stop instead of finding no match", async () => {
    const client = createTestQueryClient();
    client.setQueryDefaults(["capabilities"], {
      gcTime: Number.POSITIVE_INFINITY,
      staleTime: Number.POSITIVE_INFINITY,
    });
    client.setQueryData(["capabilities"], {
      services: { tiles: { available: true, provides: ["tiles"] } },
      features: {},
    });
    answer = () => complete();
    search("leipz", { stop: true, client });
    expect(await screen.findByText("search.addressesNotOffered")).toBeInTheDocument();
    expect(screen.queryByText(NONE)).toBeNull();
  });
});

describe("Enter in a phone's search for a stop", () => {
  it("searches again after a failure", async () => {
    answer = refused(500);
    const input = search("leipz", { stop: true });
    await screen.findByText(FAILED);
    answer = () => complete(LEIPZIG);
    pressEnter(input);
    expect(await screen.findByRole("option", { name: /Leipzig/ })).toBeInTheDocument();
    expect(onPick).not.toHaveBeenCalled();
  });
});
