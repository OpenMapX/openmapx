// @vitest-environment jsdom

import {
  ALL_CATEGORIES as NATURAL_EVENT_CATEGORIES,
  useNaturalEventStore,
} from "@integrations/overlay-natural-events/store";
import { useWildfireStore } from "@integrations/overlay-wildfires/store";
import {
  apiClient,
  configureStorage,
  createOverlayStore,
  createPlace,
  getRegisteredOverlayStore,
  getStorage,
  HISTORY_STATE_KEY,
  idsFromPrimaryOrCoords,
  isOverlayActive,
  type LngLat,
  type OverlayStoreBase,
  PANEL,
  readLastMapView,
  registerOverlayEntry,
  runOverlayTransaction,
  STORAGE_KEYS,
  sessionOwner,
  setOverlayLayerVisible,
  toggleOverlay,
  useCategorySearchStore,
  useDirectionsStore,
  useImportedGeometryStore,
  useMapStore,
  useMergedPlace,
  useNavigationStore,
  usePlaceStore,
  useSavedPlacesStore,
  useSearchStore,
  useSidebarStore,
  writeLastMapView,
} from "@openmapx/core";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openLabeledPlace } from "@/components/panels/saved/openLabeledPlace";
import { SavedPlacesMirror } from "@/components/pwa/SavedPlacesMirror";
import { applySearchAction } from "@/components/search/applySearchAction";
import { resolveLabeledPlaceAction, resolveSearchAction } from "@/components/search/searchAction";
import { requestDeepLinkUpdate, shareCurrentUrl } from "@/lib/deepLink";
import * as idb from "@/lib/idbStore";
import { openSavedPlace } from "@/lib/openSavedPlace";
import { localStorageAdapter } from "@/lib/storage";
import {
  SessionAuthorityBoundary,
  useMarkMirrorAvailable,
} from "@/providers/SessionAuthorityBoundary";
import { nth } from "@/test";

// The map provider hands out the same ref all the time.
const mapRef = vi.hoisted(() => ({ current: null }));
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef, mapReady: true }),
  useMapOptional: () => null,
}));

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const session = vi.hoisted(() => ({
  data: null as unknown,
  error: null as unknown,
  isPending: false,
}));
vi.mock("../../../../../packages/core/src/hooks/useCapabilities", () => ({
  useCapabilities: () => ({
    isPending: false,
    services: {},
    isAvailable: () => true,
    offers: () => true,
  }),
}));
vi.mock("../../../../../packages/core/src/auth/useSession", () => ({
  useSession: () => ({ data: session.data, isPending: session.isPending, error: session.error }),
}));

vi.mock("@/lib/navigation/trip/tripOwner", async (original) => ({
  ...(await original<typeof import("@/lib/navigation/trip/tripOwner")>()),
  currentAccount: () => session,
  knownOwner: async () => {
    await vi.waitUntil(() => sessionOwner(session as never) !== undefined);
    return sessionOwner(session as never);
  },
}));

import { DirectionsPanelContent } from "@/components/panels/directions/DirectionsPanelContent";
import { openBackLayer, resetBackNavigationForTests } from "@/lib/backNavigation";
import { DEEPLINK_OPEN_EVENT, DEEPLINK_UPDATE_EVENT } from "@/lib/deepLink";
import { settleHistory } from "@/test/history";
import { createQueryWrapper, createTestQueryClient } from "@/test/query";
import { ContextualOverlays } from "./ContextualOverlays";
import { DeepLinkManager } from "./DeepLinkManager";

const FALLBACK: OverlayStoreBase = {
  panelOpen: false,
  layerVisible: false,
  userRevision: 0,
  openPanel: () => {},
  closePanel: () => {},
  setLayerVisible: () => {},
};

function resetOverlay(id: string, excludes: string[] = []): void {
  createOverlayStore({ overlayId: id, extra: {} });
  registerOverlayEntry({
    id,
    getState: () => getRegisteredOverlayStore(id)?.getState() ?? FALLBACK,
    useActive: () => false,
    excludes,
  });
}

beforeEach(() => {
  // A deep-linked overlay excluding another, so applying it exercises the
  // exclusion-peer capture runOverlayTransaction now routes through.
  resetOverlay("weather", ["air-quality"]);
  resetOverlay("air-quality", ["weather"]);
  window.history.replaceState(null, "", "/");
  resetBackNavigationForTests();
  useSidebarStore.setState({ activeSidebarId: null, activeDetailId: null, collapsed: false });
  usePlaceStore.setState({ selectedPlace: null });
  useCategorySearchStore.getState().clearCategory();
});

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

const grotesquePlace = "place=style-poi%3A1&placeLocation=50.78%2C6.08&placeName=Grotesque";

describe("DeepLinkManager place shells", () => {
  it("opens a place by its id", () => {
    window.history.replaceState(null, "", `/?panel=place&${grotesquePlace}`);
    render(<DeepLinkManager />);

    expect(usePlaceStore.getState().selectedPlace).toMatchObject({
      id: "style-poi:1",
      name: "Grotesque",
      coordinates: [6.08, 50.78],
    });
  });

  it("opens a place whose id does not parse at its coordinates", () => {
    window.history.replaceState(
      null,
      "",
      "/?panel=place&place=stylePoi%3A1&placeLocation=50.78%2C6.08&placeName=Grotesque",
    );
    render(<DeepLinkManager />);

    expect(usePlaceStore.getState().selectedPlace).toMatchObject({
      id: "coordinate:50.780000,6.080000",
      name: "Grotesque",
      coordinates: [6.08, 50.78],
    });
  });

  it("applies a native incoming location instead of overwriting it from the current stores", () => {
    render(<DeepLinkManager />);
    act(() => {
      window.history.replaceState(
        null,
        "",
        "/?panel=place&place=geo%3A48.137%2C11.575&placeLocation=48.137%2C11.575&placeName=Marienplatz",
      );
      window.dispatchEvent(new Event(DEEPLINK_OPEN_EVENT));
    });
    expect(usePlaceStore.getState().selectedPlace?.name).toBe("Marienplatz");
    expect(usePlaceStore.getState().selectedPlace?.coordinates).toEqual([11.575, 48.137]);
    expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.PLACE);
  });

  it("docks a legacy standalone place-card URL", () => {
    window.history.replaceState(null, "", `/?panel=place-card&${grotesquePlace}`);
    render(<DeepLinkManager />);

    expect(useSidebarStore.getState()).toMatchObject({
      activeSidebarId: PANEL.PLACE,
      activeDetailId: null,
    });
    expect(usePlaceStore.getState().selectedPlace?.name).toBe("Grotesque");
  });

  it("restores a place card beside its category sidebar", () => {
    window.history.replaceState(
      null,
      "",
      `/?panel=category&category=restaurants&${grotesquePlace}`,
    );
    render(<DeepLinkManager />);

    expect(useSidebarStore.getState()).toMatchObject({
      activeSidebarId: PANEL.CATEGORY,
      activeDetailId: PANEL.PLACE_CARD,
    });
    expect(useCategorySearchStore.getState().activeCategory).toBe("restaurants");
    expect(usePlaceStore.getState().selectedPlace?.name).toBe("Grotesque");
  });

  it("rehydrates a legacy standalone card on browser history navigation", () => {
    window.history.replaceState(
      null,
      "",
      `/?panel=category&category=restaurants&${grotesquePlace}`,
    );
    render(<DeepLinkManager />);

    act(() => {
      window.history.pushState(null, "", `/?panel=place-card&${grotesquePlace}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    expect(useSidebarStore.getState()).toMatchObject({
      activeSidebarId: PANEL.PLACE,
      activeDetailId: null,
    });
    expect(useCategorySearchStore.getState().activeCategory).toBeNull();
  });
});

describe("DeepLinkManager overlay application", () => {
  it("opens a deep-linked overlay (user intent) and closes its exclusion peer through the transaction", () => {
    getRegisteredOverlayStore("air-quality")?.getState().openPanel();
    expect(isOverlayActive("air-quality")).toBe(true);

    window.history.replaceState(null, "", "/?overlay=weather");
    render(<DeepLinkManager />);

    expect(isOverlayActive("weather")).toBe(true);
    expect(isOverlayActive("air-quality")).toBe(false);
  });

  it("closes an overlay no longer named by the link", () => {
    getRegisteredOverlayStore("weather")?.getState().openPanel();
    expect(isOverlayActive("weather")).toBe(true);

    window.history.replaceState(null, "", "/?overlay=air-quality");
    render(<DeepLinkManager />);

    expect(isOverlayActive("air-quality")).toBe(true);
    expect(isOverlayActive("weather")).toBe(false);
    expect(window.location.search).toContain("overlay=air-quality");
    expect(window.location.search).not.toContain("overlay-air-quality");
  });

  it("keeps only the natural-event categories the layer shows", () => {
    useNaturalEventStore.setState({ activeCategories: new Set(NATURAL_EVENT_CATEGORIES) });

    window.history.replaceState(null, "", "/?naturalEventCategories=snow");
    render(<DeepLinkManager />);
    expect([...useNaturalEventStore.getState().activeCategories]).toEqual([
      ...NATURAL_EVENT_CATEGORIES,
    ]);

    act(() => {
      window.history.replaceState(null, "", "/?naturalEventCategories=snow,floods");
      window.dispatchEvent(new Event(DEEPLINK_OPEN_EVENT));
    });
    expect([...useNaturalEventStore.getState().activeCategories]).toEqual(["floods"]);
  });

  it("reads the hotspot sensor of a wildfire link as an instrument family", () => {
    useWildfireStore.setState({ source: "viirs" });

    window.history.replaceState(null, "", "/?wildfires=2,modis,0");
    render(<DeepLinkManager />);
    expect(useWildfireStore.getState()).toMatchObject({ dayRange: 2, source: "modis" });

    act(() => {
      window.history.replaceState(null, "", "/?wildfires=1,VIIRS_SNPP_NRT,0");
      window.dispatchEvent(new Event(DEEPLINK_OPEN_EVENT));
    });
    expect(useWildfireStore.getState()).toMatchObject({ dayRange: 1, source: "modis" });

    act(() => {
      window.history.replaceState(null, "", "/?wildfires=3,slstr,0");
      window.dispatchEvent(new Event(DEEPLINK_OPEN_EVENT));
    });
    expect(useWildfireStore.getState()).toMatchObject({ dayRange: 3, source: "slstr" });
  });

  it("leaves an automation-opened overlay alone when the link does not name it", () => {
    // Contextual automation (e.g. transit directions) opened this overlay; its
    // userRevision is untouched because nobody chose it by hand.
    runOverlayTransaction("air-quality", { panelOpen: true }, { kind: "automation", owner: "t" });
    expect(isOverlayActive("air-quality")).toBe(true);

    // A link that only carries a camera says nothing about overlays.
    window.history.replaceState(null, "", "/?map=52.5,13.4,11,0,0");
    render(<DeepLinkManager />);

    expect(isOverlayActive("air-quality")).toBe(true);
    expect(getRegisteredOverlayStore("air-quality")?.getState().userRevision).toBe(0);
    expect(window.location.search).toContain("overlay=air-quality");
  });
});

describe("DeepLinkManager and trip overlays", () => {
  function page() {
    return (
      <>
        <ContextualOverlays />
        <DeepLinkManager />
      </>
    );
  }

  function writeNow(): void {
    act(() => {
      window.dispatchEvent(new Event(DEEPLINK_UPDATE_EVENT));
    });
  }

  beforeEach(() => {
    resetOverlay("traffic-flow");
    useDirectionsStore.setState({ isOpen: false, mode: "driving" });
    useNavigationStore.setState({ status: "idle", kind: "ground", mode: "driving" });
  });

  afterEach(() => {
    cleanup();
    useNavigationStore.setState({ status: "idle", kind: "ground", mode: "driving" });
  });

  it("keeps an overlay the trip switched on out of the URL, so a reload mid-trip still turns it off at End", () => {
    render(page());
    act(() => useNavigationStore.setState({ status: "navigating" }));
    expect(isOverlayActive("traffic-flow")).toBe(true);
    writeNow();
    expect(window.location.search).not.toContain("traffic-flow");

    // The page reloads mid-trip (the shell's WebView restarts) at the same
    // URL, and the native session brings navigation back.
    const tripUrl = `${window.location.pathname}${window.location.search}`;
    cleanup();
    resetOverlay("traffic-flow");
    useNavigationStore.setState({ status: "idle" });
    window.history.replaceState(null, "", tripUrl);
    render(page());
    act(() => useNavigationStore.setState({ status: "navigating" }));
    expect(isOverlayActive("traffic-flow")).toBe(true);

    act(() => useNavigationStore.setState({ status: "idle" }));
    expect(isOverlayActive("traffic-flow")).toBe(false);
  });

  it("still writes a trip overlay the user had on before the trip", () => {
    toggleOverlay("traffic-flow", { kind: "user" });
    render(page());
    act(() => useNavigationStore.setState({ status: "navigating" }));
    writeNow();
    expect(window.location.search).toContain("overlay=traffic-flow");
  });

  it("writes a trip overlay once the user chooses it during the trip", () => {
    render(page());
    act(() => useNavigationStore.setState({ status: "navigating" }));
    act(() => setOverlayLayerVisible("traffic-flow", true, { kind: "user" }));
    writeNow();
    expect(window.location.search).toContain("overlay=traffic-flow");
  });
});

describe("DeepLinkManager history entries", () => {
  async function settled(): Promise<void> {
    await act(settleHistory);
  }

  function writeNow(): void {
    act(() => {
      window.dispatchEvent(new Event(DEEPLINK_UPDATE_EVENT));
    });
  }

  it("gives an opened place card its own entry, which Back closes without rebuilding the list", async () => {
    window.history.replaceState(null, "", "/?panel=category&category=restaurants");
    render(<DeepLinkManager />);
    const listRevision = useCategorySearchStore.getState().searchRevision;

    act(() => {
      usePlaceStore.getState().setSelectedPlace(
        createPlace({
          ...idsFromPrimaryOrCoords("style-poi:1", [6.08, 50.78]),
          name: "Grotesque",
          address: "Grotesque",
          coordinates: [6.08, 50.78],
        }),
      );
      useSidebarStore.getState().openDetail(PANEL.PLACE_CARD);
    });
    writeNow();
    expect(window.location.search).toContain("place=");
    expect(window.history.state[HISTORY_STATE_KEY].depth).toBe(1);

    window.history.back();
    await settled();

    expect(usePlaceStore.getState().selectedPlace).toBeNull();
    expect(useSidebarStore.getState()).toMatchObject({
      activeSidebarId: PANEL.CATEGORY,
      activeDetailId: null,
    });
    expect(useCategorySearchStore.getState().activeCategory).toBe("restaurants");
    // Closed in place: the list was not cleared and searched again.
    expect(useCategorySearchStore.getState().searchRevision).toBe(listRevision);
    expect(window.location.search).not.toContain("place=");
  });

  it.each([
    { entry: "the card's entry", depth: 1, open: () => undefined },
    {
      entry: "the entry of a board left with the card",
      depth: 2,
      open: () => openBackLayer(vi.fn()),
    },
  ])("rewrites $entry, so Back does not reopen a closed card", async ({ depth, open }) => {
    window.history.pushState(null, "", "/elsewhere");
    window.history.pushState(null, "", "/?panel=category&category=restaurants");
    resetBackNavigationForTests();
    render(<DeepLinkManager />);
    act(() => {
      usePlaceStore.getState().setSelectedPlace(
        createPlace({
          ...idsFromPrimaryOrCoords("style-poi:1", [6.08, 50.78]),
          name: "Grotesque",
          address: "Grotesque",
          coordinates: [6.08, 50.78],
        }),
      );
      useSidebarStore.getState().openDetail(PANEL.PLACE_CARD);
    });
    writeNow();
    const board = open();
    expect(window.history.state[HISTORY_STATE_KEY].depth).toBe(depth);

    act(() => {
      board?.release();
      usePlaceStore.getState().setSelectedPlace(null);
      useSidebarStore.getState().closeDetail();
    });
    writeNow();
    expect(window.history.state[HISTORY_STATE_KEY].depth).toBe(depth);
    expect(window.location.search).not.toContain("place=");

    // The entry below shows the same list, so Back steps over it and closes
    // the list's page instead of doing nothing visible.
    window.history.back();
    await settled();
    expect(window.location.pathname).toBe("/elsewhere");
    expect(usePlaceStore.getState().selectedPlace).toBeNull();
  });

  it("goes back from the directions to the tracks of an imported file", async () => {
    render(<DeepLinkManager />);
    act(() => {
      useImportedGeometryStore
        .getState()
        .setImported({ name: "hike.gpx", geojson: { type: "FeatureCollection", features: [] } });
      useSidebarStore.getState().openSidebar(PANEL.IMPORTED);
    });
    writeNow();
    act(() => useSidebarStore.getState().openSidebar(PANEL.DIRECTIONS));
    writeNow();

    window.history.back();
    await settled();
    expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.IMPORTED);
  });

  it("opens a saved list without moving the map from the view of the link", () => {
    window.history.replaceState(null, "", "/?panel=saved&savedTab=lists&savedList=list-1");
    render(<DeepLinkManager />);

    expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.SAVED);
    expect(useSavedPlacesStore.getState()).toMatchObject({
      selectedListId: "list-1",
      listToFrame: null,
    });
    useSavedPlacesStore.getState().clearSelectedList();
  });

  it("restores a text search from its link", () => {
    window.history.replaceState(
      null,
      "",
      "/?panel=category&search=pizza&bounds=6.0%2C50.7%2C6.1%2C50.8",
    );
    render(<DeepLinkManager />);

    expect(useCategorySearchStore.getState()).toMatchObject({
      mode: "text",
      textQuery: "pizza",
      activeCategory: null,
    });
    expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.CATEGORY);
    expect(window.location.search).toContain("search=pizza");
  });
});

describe("DeepLinkManager directions waypoints", () => {
  const aachen: [number, number] = [6.08, 50.78];
  const koeln: [number, number] = [6.96, 50.94];
  const berlin: [number, number] = [13.405, 52.52];

  beforeEach(() => {
    cleanup();
    useDirectionsStore.getState().close();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    useDirectionsStore.getState().close();
  });

  function writeNow(): void {
    act(() => {
      window.dispatchEvent(new Event(DEEPLINK_UPDATE_EVENT));
    });
  }

  function wp(): string[] {
    return new URLSearchParams(window.location.search).getAll("waypoint");
  }

  /** What a reload or an opened shared link does: reset, then read the URL. */
  function reopen(search: string): void {
    act(() => {
      useDirectionsStore.getState().close();
      window.history.replaceState(null, "", `/${search}`);
      window.dispatchEvent(new Event(DEEPLINK_OPEN_EVENT));
    });
  }

  function slots() {
    return useDirectionsStore.getState().waypoints.map((w) => ({
      coords: w.coords,
      label: w.label,
      schedule: w.schedule,
    }));
  }

  function openDirections(): void {
    useDirectionsStore.getState().open();
    useSidebarStore.getState().openSidebar(PANEL.DIRECTIONS);
  }

  it("reopens transit timing, preferences, appointments and the original place", () => {
    render(<DeepLinkManager />);
    const arrival = new Date("2026-12-19T14:00:00Z");
    const place = { placeId: "osm:node/9", routingEntrance: berlin, ids: { osm: "node/9" } };
    act(() => {
      const d = useDirectionsStore.getState();
      d.setWaypoint(0, aachen, "Aachen");
      d.setWaypoint(1, berlin, "Museum", place);
      d.setWaypointSchedule(1, { dwellSeconds: 120 });
      d.setMode("transit");
      d.setTransitTimeMode("arrive");
      d.setTransitArrivalTime(arrival);
      d.setWheelchairRequired(true);
      d.toggleTransitPreferredMode("train");
      openDirections();
    });
    writeNow();
    reopen(window.location.search);
    const state = useDirectionsStore.getState();
    expect(state).toMatchObject({
      mode: "transit",
      transitTimeMode: "arrive",
      transitArrivalTime: arrival,
      wheelchairRequired: true,
      transitPreferredModes: ["train"],
    });
    expect(state.waypoints.at(-1)).toMatchObject({
      coords: berlin,
      label: "Museum",
      place,
      schedule: { dwellSeconds: 120 },
    });
  });

  it("puts a blank origin and a destination back into their own fields", () => {
    render(<DeepLinkManager />);
    act(() => {
      useDirectionsStore.getState().setWaypoint(1, berlin, "Berlin");
      openDirections();
    });
    writeNow();
    expect(wp()).toEqual(["", "52.52,13.405,Berlin"]);

    reopen(window.location.search);
    expect(nth(slots(), 0).coords).toBeNull();
    expect(slots()[1]).toMatchObject({ coords: berlin, label: "Berlin" });
  });

  it("keeps a blank intermediate stop in its slot", () => {
    render(<DeepLinkManager />);
    act(() => {
      const d = useDirectionsStore.getState();
      d.addWaypoint(0);
      d.setWaypoint(0, aachen, "Aachen");
      d.setWaypoint(2, berlin, "Berlin");
      openDirections();
    });
    writeNow();

    reopen(window.location.search);
    expect(slots()).toHaveLength(3);
    expect(nth(slots(), 1).coords).toBeNull();
    expect(slots()[2]).toMatchObject({ coords: berlin, label: "Berlin" });
  });

  it("keeps a schedule on its own stop after a blank one", () => {
    const schedule = { arriveBy: "2026-09-02T14:00", dwellSeconds: 1800 };
    render(<DeepLinkManager />);
    act(() => {
      const d = useDirectionsStore.getState();
      d.addWaypoint(0);
      d.addWaypoint(1);
      d.setWaypoint(0, aachen, "Aachen");
      d.setWaypoint(2, koeln, "Koeln");
      d.setWaypoint(3, berlin, "Berlin");
      d.setWaypointSchedule(2, schedule);
      openDirections();
    });
    writeNow();

    reopen(window.location.search);
    expect(slots()[2]).toMatchObject({ coords: koeln, label: "Koeln", schedule });
    expect(nth(slots(), 3).schedule).toBeUndefined();
  });

  it("keeps a schedule on the destination after a blank stop", () => {
    render(<DeepLinkManager />);
    act(() => {
      const d = useDirectionsStore.getState();
      d.addWaypoint(0);
      d.setWaypoint(0, aachen, "Aachen");
      d.setWaypoint(2, berlin, "Berlin");
      d.setWaypointSchedule(2, { arriveBy: "2026-09-02T14:00" });
      openDirections();
    });
    writeNow();

    reopen(window.location.search);
    expect(slots()[2]).toMatchObject({
      coords: berlin,
      label: "Berlin",
      schedule: { arriveBy: "2026-09-02T14:00" },
    });
  });

  it("keeps navigation defaults across camera reloads and temporary shared route options", () => {
    const original = getStorage();
    const memory = new Map<string, string>();
    configureStorage({
      getString: (key) => memory.get(key) ?? null,
      setString: (key, value) => memory.set(key, value),
      remove: (key) => memory.delete(key),
    });
    try {
      const directions = useDirectionsStore.getState();
      directions.setAvoidHighways(true);
      directions.setAvoidFerries(true);
      directions.setAvoidTolls(true);
      directions.setBikeProfile("gravel");
      const storedPrefs = () => [...memory].filter(([key]) => key.startsWith("openmapx:routing:"));
      const saved = storedPrefs();
      const defaults = {
        avoidHighways: true,
        avoidFerries: true,
        avoidTolls: true,
        bikeProfile: "gravel",
      };
      window.history.replaceState(null, "", "/?map=50.94,6.96,12");
      render(<DeepLinkManager />);
      expect(useDirectionsStore.getState()).toMatchObject(defaults);
      expect(storedPrefs()).toEqual(saved);
      reopen(
        "?panel=directions&mode=cycling&bikeProfile=road&avoid=ferries&waypoint=50.78,6.08&waypoint=52.52,13.405",
      );
      expect(useDirectionsStore.getState()).toMatchObject({
        avoidHighways: false,
        avoidFerries: true,
        avoidTolls: false,
        bikeProfile: "road",
      });
      expect(storedPrefs()).toEqual(saved);
      act(() => directions.close());
      expect(useDirectionsStore.getState()).toMatchObject(defaults);
    } finally {
      cleanup();
      configureStorage(original);
      useDirectionsStore.getState().hydrateRoutePrefs();
    }
  });

  it("opens an existing fully specified link unchanged", () => {
    window.history.replaceState(
      null,
      "",
      "/?panel=directions&waypoint=50.78%2C6.08%2CAachen&waypoint=52.52%2C13.405%2CBerlin",
    );
    render(<DeepLinkManager />);

    expect(slots()).toHaveLength(2);
    expect(slots()[0]).toMatchObject({ coords: aachen, label: "Aachen" });
    expect(slots()[1]).toMatchObject({ coords: berlin, label: "Berlin" });
    expect(wp()).toEqual(["50.78,6.08,Aachen", "52.52,13.405,Berlin"]);
  });

  it("reads a three-stop cycling link with a stop schedule into the store and the panel", () => {
    // The panel's own requests are not under test; every one of them fails.
    vi.stubGlobal("fetch", async () => Response.json({ error: "unavailable" }, { status: 503 }));
    const link =
      "/?panel=directions&mode=cycling&bikeProfile=road&avoid=ferries" +
      "&waypoint=50.78%2C6.08%2CAachen&waypoint=50.94%2C6.96%2CKoeln&waypoint=52.52%2C13.405%2CBerlin" +
      "&schedule=1%7C1%2Ca%3D2026-09-02T14%3A00%2Cw%3D30";
    window.history.replaceState(null, "", link);

    render(
      <>
        <DeepLinkManager />
        <DirectionsPanelContent />
      </>,
      { wrapper: createQueryWrapper() },
    );

    expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.DIRECTIONS);
    expect(useDirectionsStore.getState()).toMatchObject({
      isOpen: true,
      mode: "cycling",
      bikeProfile: "road",
      avoidFerries: true,
      avoidHighways: false,
      avoidTolls: false,
    });
    expect(slots()).toEqual([
      { coords: aachen, label: "Aachen", schedule: undefined },
      {
        coords: koeln,
        label: "Koeln",
        schedule: { arriveBy: "2026-09-02T14:00", dwellSeconds: 1800 },
      },
      { coords: berlin, label: "Berlin", schedule: undefined },
    ]);
    expect(
      screen.getAllByRole("combobox").map((input) => (input as HTMLInputElement).value),
    ).toEqual(["Aachen", "Koeln", "Berlin"]);
    expect(
      (screen.getByRole("radio", { name: "directions.cycling" }) as HTMLInputElement).checked,
    ).toBe(true);

    writeNow();
    const written = new URLSearchParams(window.location.search);
    expect(written.getAll("waypoint")).toEqual([
      "50.78,6.08,Aachen",
      "50.94,6.96,Koeln",
      "52.52,13.405,Berlin",
    ]);
    expect(written.get("schedule")).toBe("1|1,a=2026-09-02T14:00,w=30");
    expect(written.get("mode")).toBe("cycling");
  });

  it("still reads an existing single-waypoint link as the origin", () => {
    window.history.replaceState(null, "", "/?panel=directions&waypoint=50.78%2C6.08%2CAachen");
    render(<DeepLinkManager />);

    expect(slots()[0]).toMatchObject({ coords: aachen, label: "Aachen" });
    expect(nth(slots(), 1).coords).toBeNull();
  });
});

describe("DeepLinkManager integration panels", () => {
  it("leaves an open integration panel out of the link", () => {
    render(<DeepLinkManager />);
    act(() => {
      useSidebarStore.getState().openSidebar("integration:acme");
      window.dispatchEvent(new Event(DEEPLINK_UPDATE_EVENT));
    });
    expect(useSidebarStore.getState().activeSidebarId).toBe("integration:acme");
    expect(new URLSearchParams(window.location.search).has("panel")).toBe(false);
  });
});

describe("session map state", () => {
  const home = {
    id: "private",
    label: "Home",
    name: "Private house",
    address: null,
    icon: null,
    placeId: "style-poi:1",
    lat: 50,
    lng: 6,
  };
  const authority = (id: string) => ({ user: { id }, session: { id } });
  const tree = () => (
    <SessionAuthorityBoundary>
      <DeepLinkManager />
    </SessionAuthorityBoundary>
  );
  const OfflineCopyOf = ({ owner }: { owner: string }) => {
    const markMirrorAvailable = useMarkMirrorAvailable();
    useEffect(() => markMirrorAvailable?.(owner), [markMirrorAvailable, owner]);
    return null;
  };
  const flyTo = (center: LngLat, zoom = 15) => {
    useMapStore.getState().setViewport({ center, zoom });
    writeLastMapView({ center, zoom });
  };
  afterEach(() => {
    session.isPending = false;
    session.data = null;
    session.error = null;
    useDirectionsStore.getState().close();
    useMapStore.setState(useMapStore.getInitialState());
    usePlaceStore.getState().setSelectedPlace(null);
    useSearchStore.getState().reset();
    vi.unstubAllGlobals();
  });
  it.each(["shared", "saved"])(
    "restores a credited %s row for directions when the resolver returns 404",
    async (source) => {
      const ids = { osm: "node/1", overture: "00000000-0000-4000-8000-000000000001" };
      const credit = { sourceId: "osm", name: "OpenStreetMap" };
      const place = {
        name: "Cafe",
        address: "Main Street",
        lat: 51,
        lng: 6,
        placeId: "osm:node/1",
        ids,
        fieldContributors: { name: [credit] },
      };
      const row = {
        ...place,
        id: "0193e4a0-0000-7000-8000-000000000101",
        listId: "0193e4a0-0000-7000-8000-000000000001",
        createdAt: "2026-01-01T00:00:00Z",
        sortOrder: 0,
        note: null,
      };
      const shared = source === "shared";
      if (!shared) session.data = authority("a");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json(
            shared
              ? { type: "list", mode: "snapshot", name: "Dinner", icon: null, places: [place] }
              : { places: [row] },
            { headers: { "cache-control": "no-store" } },
          ),
        ),
      );
      if (shared)
        window.history.replaceState(
          null,
          "",
          "/?panel=place&place=osm%3Anode%2F1&placeLocation=51%2C6&placeName=Cafe&savedReference=1#sharedPlace=abcdefghijklmnopqrst",
        );
      else {
        const first = render(<DeepLinkManager />);
        act(() => {
          openSavedPlace(row, flyTo);
          window.dispatchEvent(new Event(DEEPLINK_UPDATE_EVENT));
        });
        expect(window.location.hash).toBe(`#savedRow=${row.listId}:${row.id}`);
        first.unmount();
        usePlaceStore.getState().setSelectedPlace(null);
      }
      const get = vi
        .spyOn(apiClient, "get")
        .mockRejectedValue(Object.assign(new Error("Not found"), { status: 404 }));
      const client = createTestQueryClient();
      try {
        render(<DeepLinkManager />);
        await waitFor(() =>
          expect(usePlaceStore.getState().selectedPlace?.address).toBe(place.address),
        );
        const view = renderHook(
          () =>
            useMergedPlace(
              usePlaceStore((s) => s.selectedPlace),
              "en",
            ),
          {
            wrapper: createQueryWrapper(client),
          },
        );
        await waitFor(() => expect(view.result.current.place?.liveDetailsUnavailable).toBe(true));
        expect(get.mock.calls[0]?.[1]).toMatchObject({ savedReference: "1" });
        expect(new URL(requestDeepLinkUpdate()).hash).toBe("");
        expect(view.result.current.place).toMatchObject({
          address: place.address,
          ids,
          fieldContributors: place.fieldContributors,
          coordinates: [6, 51],
        });
        const destination = view.result.current.place;
        if (!destination) throw new Error("Missing destination");
        act(() =>
          useDirectionsStore.getState().setWaypoint(1, destination.coordinates, destination.name),
        );
        expect(useDirectionsStore.getState().waypoints[1]?.coords).toEqual([6, 51]);
      } finally {
        get.mockRestore();
        client.clear();
      }
    },
  );
  it("reads a saved place of an account from a link once the account is known", async () => {
    const row = {
      id: "0193e4a0-0000-7000-8000-000000000101",
      listId: "0193e4a0-0000-7000-8000-000000000001",
      name: "Cafe",
      address: "Main Street",
      lat: 51,
      lng: 6,
      placeId: "osm:node/1",
      createdAt: "2026-01-01T00:00:00Z",
      sortOrder: 0,
      note: null,
    };
    const fetcher = vi.fn(async () =>
      Response.json({ places: [row] }, { headers: { "cache-control": "no-store" } }),
    );
    vi.stubGlobal("fetch", fetcher);
    window.history.replaceState(
      null,
      "",
      `/?panel=place&place=osm%3Anode%2F1&placeLocation=51%2C6&placeName=Cafe&savedReference=1#savedRow=${row.listId}:${row.id}`,
    );
    session.isPending = true;
    const view = render(tree());
    session.isPending = false;
    session.error = new TypeError("offline");
    view.rerender(tree());
    expect(usePlaceStore.getState().selectedPlace).toMatchObject({ name: "Cafe", address: "" });
    expect(fetcher).not.toHaveBeenCalled();

    session.data = authority("a");
    session.error = null;
    view.rerender(tree());
    await waitFor(() =>
      expect(usePlaceStore.getState().selectedPlace?.address).toBe("Main Street"),
    );

    session.data = null;
    view.rerender(tree());
    expect(usePlaceStore.getState().selectedPlace).toBeNull();
  });

  it("keeps a shared place opened while the initial session lookup is pending", () => {
    window.history.replaceState(null, "", `/?panel=place&${grotesquePlace}`);
    session.isPending = true;
    const view = render(tree());
    expect(usePlaceStore.getState().selectedPlace?.name).toBe("Grotesque");
    session.isPending = false;
    view.rerender(tree());
    expect(usePlaceStore.getState().selectedPlace?.name).toBe("Grotesque");
    expect(window.location.search).toContain("placeName=Grotesque");
  });

  it.each([
    ["mirror first", "a"],
    ["session first", "a"],
    ["mirror first", "b"],
  ])("opens a shared place with %s and confirmed owner %s", async (order, owner) => {
    const previous = getStorage();
    configureStorage(localStorageAdapter);
    localStorage.setItem(STORAGE_KEYS.rememberMapView.key, "true");
    localStorage.setItem(STORAGE_KEYS.offlineSavedPlaces.key, "true");
    const client = createTestQueryClient();
    client.setQueryDefaults(["labeledPlaces"], { gcTime: Infinity });
    const mirror = { version: 1, userId: "a", labels: [home] };
    let finish!: (value: typeof mirror) => void;
    const pending = new Promise<typeof mirror>((resolve) => {
      finish = resolve;
    });
    const read = vi.spyOn(idb, "idbGet").mockReturnValue(pending);
    const page = () => (
      <SessionAuthorityBoundary>
        <SavedPlacesMirror />
        <DeepLinkManager />
      </SessionAuthorityBoundary>
    );
    try {
      session.isPending = true;
      window.history.replaceState(null, "", `/?panel=place&${grotesquePlace}&map=50.78,6.08,15`);
      flyTo([6.08, 50.78]);
      const view = render(page(), { wrapper: createQueryWrapper(client) });
      if (order === "mirror first") {
        await act(async () => finish(mirror));
        expect(client.getQueryData(["labeledPlaces", false])).toEqual([home]);
      }
      session.isPending = false;
      session.data = authority(owner);
      view.rerender(page());
      await act(async () => finish(mirror));
      if (owner === "a") {
        expect(usePlaceStore.getState().selectedPlace?.name).toBe("Grotesque");
        expect(window.location.search).toContain("placeName=Grotesque");
        expect(window.location.search).toContain("map=");
        expect(readLastMapView()?.center).toEqual([6.08, 50.78]);
        session.data = { user: { id: owner }, session: { id: "replacement" } };
        view.rerender(page());
      }
      expect(window.location.search).toBe("");
      expect(usePlaceStore.getState().selectedPlace).toBeNull();
      expect(readLastMapView()).toBeNull();
    } finally {
      cleanup();
      client.clear();
      read.mockRestore();
      localStorage.clear();
      configureStorage(previous);
    }
  });

  it.each([
    "autocomplete",
    "empty search",
    "saved list",
    "offline",
    "offline 401",
    "dismissed",
    "directions",
    "phone stop",
    "nearby",
    "cancel nearby",
  ])("clears %s before the next session mounts", async (source) => {
    const previous = getStorage();
    const memory = new Map([[STORAGE_KEYS.rememberMapView.key, "true"]]);
    configureStorage({
      getString: (key) => memory.get(key) ?? null,
      setString: (k, v) => memory.set(k, v),
      remove: (k) => memory.delete(k),
    });
    try {
      let offline = source.startsWith("offline");
      session.data = offline ? null : authority("a");
      session.error = offline ? new TypeError("offline") : null;
      // Without a connection only the offline copy shows an account's places.
      const page = () => (
        <SessionAuthorityBoundary>
          {offline && <OfflineCopyOf owner="a" />}
          <DeepLinkManager />
        </SessionAuthorityBoundary>
      );
      const view = render(page());
      act(() => {
        const directions = useDirectionsStore.getState();
        if (source === "autocomplete" || source === "empty search" || source === "phone stop") {
          const action =
            source === "autocomplete"
              ? resolveSearchAction(
                  {
                    id: home.id,
                    placeId: home.placeId,
                    label: home.label,
                    type: "labeled_place",
                    coordinates: [6, 50],
                  },
                  {
                    query: "home",
                    recordHistory: false,
                    stopSearch: false,
                    dataSourceCategoryIds: [],
                  },
                )
              : resolveLabeledPlaceAction(home, source === "phone stop");
          applySearchAction(action, {
            input: null,
            mapRef: { current: null },
            flyTo,
            fitBounds: vi.fn(),
            selectWithEnrichment: vi.fn(),
            stopSearch: {
              initialQuery: "",
              placeholder: "",
              onPick: (stop) => {
                directions.open();
                directions.setWaypoint(1, stop.coordinates, stop.label);
              },
            },
            finishStopSearch: vi.fn(),
            runRecent: vi.fn(),
          });
        } else if (source === "saved list") {
          openSavedPlace({ ...home, listId: "list" }, flyTo);
        } else {
          openLabeledPlace(home, flyTo);
          const selection = usePlaceStore.getState();
          const place = selection.selectedPlace;
          if (!place) throw new Error("Missing selection");
          if (source === "directions") {
            directions.setWaypoint(1, place.coordinates, place.name);
            directions.open();
            selection.setSelectedPlace(null);
            useSidebarStore.getState().openSidebar(PANEL.DIRECTIONS);
          } else if (source.includes("nearby")) {
            selection.setSelectedPlace(null);
            useCategorySearchStore.getState().openExploreBox(place);
            if (source === "cancel nearby") {
              useCategorySearchStore.getState().closeExploreBox();
              selection.setSelectedPlace(place);
            }
          } else if (source === "dismissed") {
            selection.setSelectedPlace(null);
            useSidebarStore.getState().closeAll();
          }
        }
        if (source !== "dismissed") window.dispatchEvent(new Event(DEEPLINK_UPDATE_EVENT));
      });
      if (source === "dismissed")
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 200));
        });
      if (source === "phone stop" || source === "directions")
        expect(window.location.search).toContain("waypoint");
      else expect(readLastMapView()?.center).toEqual([6, 50]);
      session.data = source === "autocomplete" || source === "directions" ? authority("b") : null;
      session.error = source === "offline 401" ? { status: 401 } : null;
      offline = false;
      view.rerender(page());
      expect.soft(window.location.search).toBe("");
      expect.soft(usePlaceStore.getState().selectedPlace).toBeNull();
      expect.soft(useSearchStore.getState().query).toBe("");
      expect.soft(useCategorySearchStore.getState().anchor).toBeNull();
      expect.soft(useDirectionsStore.getState().waypoints.every((w) => !w.coords)).toBe(true);
      expect
        .soft(useSidebarStore.getState())
        .toMatchObject({ activeSidebarId: null, activeDetailId: null });
      expect.soft(readLastMapView()).toBeNull();
      expect(useMapStore.getState().center).toEqual(useMapStore.getInitialState().center);
    } finally {
      configureStorage(previous);
    }
  });
  it("shares the selected label and camera through the ordinary map URL", async () => {
    session.data = authority("a");
    const share = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { share });
    render(tree());
    act(() => openLabeledPlace(home, flyTo));
    await shareCurrentUrl({ title: home.name });
    expect(share).toHaveBeenCalledWith(
      expect.objectContaining({ url: window.location.href.split("#")[0] }),
    );
    expect(window.location.search).toContain("placeLocation=50%2C6");
    expect(window.location.search).toContain("map=");
  });
});
