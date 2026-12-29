import { createPlace, type Place, type PlacePhoto, usePlaceStore } from "@openmapx/core";
import {
  buildAttributionPresentation,
  projectAttributionPresentations,
} from "@openmapx/core/attribution";
import { OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import type { MergedDeparture } from "@openmapx/mobility-core/transit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { offlineMapCredits } from "@/lib/map";
import { useVisibleMapCredits } from "@/lib/visibleMapCredits";
import { DetailChromeContext } from "../DetailShell";
import { MobileSheetContext } from "../sheet/sheetState";
import type { PlaceDeparturesViewProps } from "../transit/PlaceDeparturesView";
import { PlaceDetailContent } from "./PlaceDetailContent";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "en",
}));

// The detail and its saved-place hooks share this signed-out session.
// Better Auth's delayed listener cleanup can otherwise outlive jsdom.
vi.mock("../../../../../../packages/core/src/auth/useSession", () => ({
  useSession: () => ({ data: null, isPending: false, error: null }),
}));

const aggregateState = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock("@openmapx/mangrove-react", () => ({
  useReviewAggregate: () => ({ data: aggregateState.data, isLoading: false }),
}));

// Stub useBrandDetail so the brand-header tests below control `logoFile` deterministically instead
// of depending on a real fetch. All other @openmapx/core exports pass through
// untouched: in particular firstBrandIdentity, which PlaceDetailContent
// itself now calls to resolve a place's brand identity from its osmTags.
const mockUseBrandDetail = vi.fn();
const mockUseBrandLogoAttribution = vi.fn();
vi.mock("@openmapx/core", async () => {
  const actual = await vi.importActual<typeof import("@openmapx/core")>("@openmapx/core");
  return {
    ...actual,
    useBrandDetail: (qid: string | null) => mockUseBrandDetail(qid),
    useBrandLogoAttribution: () => mockUseBrandLogoAttribution(),
  };
});

beforeEach(() => {
  aggregateState.data = undefined;
  mockUseBrandDetail.mockReturnValue({ data: undefined });
  mockUseBrandLogoAttribution.mockReturnValue({ data: undefined });
});

vi.mock("./PlacePhotoGallery", () => ({
  PlacePhotoGallery: () => null,
}));

vi.mock("../transit/TripDetailView", () => ({
  TripDetailView: ({ onBack }: { onBack: () => void }) => (
    <button type="button" onClick={onBack}>
      Selected trip
    </button>
  ),
}));
vi.mock("../transit/PlaceDeparturesView", () => ({
  PlaceDeparturesView: ({ tab, onTab, onBack, onDepartureClick }: PlaceDeparturesViewProps) => (
    <>
      <span>Board of {tab}</span>
      <button type="button" onClick={() => onTab("arrivals")}>
        Arrivals
      </button>
      <button
        type="button"
        onClick={() => onDepartureClick({ route: { id: "line" } } as MergedDeparture)}
      >
        Open trip
      </button>
      <button type="button" onClick={onBack}>
        Close board
      </button>
    </>
  ),
}));
vi.mock("../transit/LineDetail", () => ({
  LineDetail: ({ hintStopId }: { hintStopId?: string }) => (
    <span data-stop={hintStopId}>Selected line</span>
  ),
}));
vi.mock("../transit/StopInfrastructureSection", () => ({ StopInfrastructureSection: () => null }));
vi.mock("../transit/PlaceTransitSection", () => ({
  PlaceTransitSection: ({
    onOpenDepartures,
    onOpenLineDetail,
  }: {
    onOpenDepartures: () => void;
    onOpenLineDetail: (route: { id: string; hintStopId?: string; providers: string[] }) => void;
  }) => (
    <>
      <button type="button" onClick={onOpenDepartures}>
        Open board
      </button>
      <button
        type="button"
        onClick={() => onOpenLineDetail({ id: "line", hintStopId: "db:A", providers: ["db"] })}
      >
        Open line
      </button>
      <button type="button" onClick={() => onOpenLineDetail({ id: "line", providers: ["db"] })}>
        Open line without a hint
      </button>
    </>
  ),
}));

// Lets individual tests drive `useSheetSentinel`'s `passed` flag directly
// instead of depending on a real IntersectionObserver callback, which jsdom
// can't fire deterministically.
const sentinelState = { passed: false };

vi.mock("../sheet/sheetState", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sheet/sheetState")>();
  return {
    ...actual,
    useSheetSentinel: () => ({ ref: () => {}, passed: sentinelState.passed }),
  };
});

// jsdom has no IntersectionObserver: useSheetSentinel (used for the docked
// action bar) needs one to exist to observe its ref.
class StubIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("IntersectionObserver", StubIntersectionObserver);

// Loads the detail makes on its own. Service capabilities are still loading (once
// loaded, an unlisted service would count as unavailable); the place has no tide
// station or marine forecast (204) and no resolved country.
const unmockedFetch = globalThis.fetch;
beforeEach(() => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://localhost");
    if (pathname === "/api/capabilities") return new Promise<Response>(() => {});
    if (pathname === "/api/integrations/transit/stops/near-place") {
      return Response.json({
        data: [
          { id: "ms:A", provider: "ms" },
          { id: "db:B", provider: "db" },
        ],
        attributions: [],
      });
    }
    if (/^\/api\/integrations\/knowledge-[a-z-]+\/(tides|marine)$/.test(pathname)) {
      return new Response(null, { status: 204 });
    }
    if (pathname === "/api/integrations/geocoding/geocode/country") {
      return Response.json({ countryCode: null });
    }
    return unmockedFetch(input, init);
  });
});

const place = {
  id: "p1",
  name: "Test Place",
  coordinates: [6.0839, 50.7753],
} as unknown as Place;

function renderAtDetent(detent: "peek" | "mid" | "full", selectedPlace = place) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (next: "peek" | "mid" | "full") => (
    <QueryClientProvider client={client}>
      <MobileSheetContext.Provider
        value={{ detent: next, isExpanded: next === "full", inSheet: true, snapTo: () => {} }}
      >
        <PlaceDetailContent place={selectedPlace} isLoading={false} />
      </MobileSheetContext.Provider>
    </QueryClientProvider>
  );
  const view = render(tree(detent));
  return {
    ...view,
    rerenderAtDetent: (next: "peek" | "mid" | "full") => view.rerender(tree(next)),
  };
}

describe("selected detail enrichment", () => {
  it("shares the linked stop matching the line provider with the panel and map", async () => {
    const view = renderAtDetent("full", { ...place, rawCategory: "transit_stop" } as Place);
    try {
      fireEvent.click(screen.getByText("Open line without a hint"));
      await waitFor(() => {
        expect(screen.getByText("Selected line")).toHaveAttribute("data-stop", "db:B");
      });
      expect(usePlaceStore.getState()).toMatchObject({
        activeRouteId: "line",
        activeRouteHintStopId: "db:B",
      });
    } finally {
      view.unmount();
      usePlaceStore.getState().setActiveRouteId(null);
    }
  });

  it.each(["trip", "line"])(
    "preserves the visible %s across identity promotion and resets it on reselection",
    (action) => {
      const provisional = createPlace({
        primaryScheme: "db",
        ids: { db: "A" },
        name: "Station A",
        address: "",
        coordinates: [8, 50],
        rawCategory: "transit_stop",
      });
      const enriched = createPlace({
        primaryScheme: "osm",
        ids: { osm: "node/1", db: "A" },
        name: "Station A",
        address: "",
        coordinates: [8, 50],
        rawCategory: "transit_stop",
      });
      usePlaceStore.getState().setSelectedPlace(provisional);
      function SelectedDetail() {
        const selected = usePlaceStore((state) => state.selectedPlace);
        return selected && <PlaceDetailContent place={selected} isLoading={false} />;
      }
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const view = render(
        <QueryClientProvider client={client}>
          <SelectedDetail />
        </QueryClientProvider>,
      );
      if (action === "trip") {
        act(() =>
          usePlaceStore.getState().setActiveTripDep({ route: { id: "line" } } as MergedDeparture),
        );
      } else {
        fireEvent.click(screen.getByText("Open line"));
      }
      const label = action === "trip" ? "Selected trip" : "Selected line";
      expect(screen.getByText(label)).toBeVisible();
      act(() =>
        usePlaceStore
          .getState()
          .enrichSelectedPlace(usePlaceStore.getState().selectionRevision, enriched),
      );
      expect(screen.getByText(label)).toBeVisible();
      if (action === "line") {
        expect(screen.getByText(label)).toHaveAttribute("data-stop", "db:A");
        expect(usePlaceStore.getState().activeRouteHintStopId).toBe("db:A");
      }
      act(() => usePlaceStore.getState().setSelectedPlace(enriched));
      expect(screen.queryByText(label)).toBeNull();
      view.unmount();
      usePlaceStore.getState().setSelectedPlace(null);
    },
  );
});

it("returns from a trip to the board's list it was opened from", () => {
  renderAtDetent("full", { ...place, rawCategory: "transit_stop" } as Place);
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  press("Open board");
  press("Arrivals");
  press("Open trip");
  press("Selected trip");
  expect(screen.getByText("Board of arrivals")).toBeVisible();

  press("Close board");
  press("Open board");
  expect(screen.getByText("Board of departures")).toBeVisible();
});

describe("PlaceDetailContent per detent", () => {
  it("keeps one category and known opening summary before actions at peek", () => {
    const { container } = renderAtDetent("peek", {
      ...place,
      name: "A very long restaurant name that must leave room for the close button",
      category: "A very long restaurant category that needs truncation",
      rating: 4.5,
      reviewCount: 12,
      openingHoursInfo: {
        status: {
          isOpen: true,
          nextChange: { kind: "closes", at: "19:00", weekday: 6, day: "today" },
        },
      },
    } as Place);
    const peek = container.querySelector("[data-omx-peek]") as HTMLElement;
    expect(screen.queryByTestId("place-rating-row")).toBeNull();
    const summary = within(peek).getByTestId("place-peek-summary");
    expect(Array.from(summary.children, (part) => part.textContent)).toEqual([
      "A very long restaurant category that needs truncation",
      "open",
      "closesAt",
    ]);
    expect(within(peek).getAllByTestId("place-peek-summary")).toHaveLength(1);
    expect(
      summary.compareDocumentPosition(within(peek).getByText("directions")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      within(peek).getByText(
        "A very long restaurant name that must leave room for the close button",
      ),
    ).toBeVisible();
    expect(within(peek).getByText("savePlace")).toBeVisible();
    expect(within(peek).getByText("share")).toBeVisible();
  });

  it("keeps unknown hours neutral and absent hours without a verdict at peek", () => {
    const unknown = renderAtDetent("peek", {
      ...place,
      category: "Cafe",
      isOpen: false,
      openingHoursInfo: { status: { isOpen: false, isUnknown: true, text: "by appointment" } },
    } as Place);
    expect(
      Array.from(screen.getByTestId("place-peek-summary").children, (part) => part.textContent),
    ).toEqual(["Cafe", "unconfirmed"]);
    unknown.unmount();

    renderAtDetent("peek", { ...place, category: "Cafe", isOpen: false } as Place);
    expect(screen.getByTestId("place-peek-summary")).toHaveTextContent(/^Cafe$/);
  });

  it("shows a known opening state beside category below the title and before actions", () => {
    renderAtDetent("mid", {
      ...place,
      category: "Restaurant",
      rating: 4.5,
      reviewCount: 12,
      openingHoursInfo: { status: { isOpen: true } },
    } as Place);
    const meta = screen.getByTestId("place-rating-row");
    expect(within(meta).getByText("4.5")).toBeVisible();
    expect(screen.queryByTestId("place-peek-summary")).toBeNull();
    const category = screen.getByText("Restaurant");
    expect(category).toBeVisible();
    expect(
      within(document.querySelector("[data-omx-peek]") as HTMLElement).getByText("open"),
    ).toBeVisible();
    expect(meta.contains(category)).toBe(false);
    const actions = screen.getByText("directions");
    expect(
      category.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("keeps unknown hours neutral and omits a verdict when status is absent", () => {
    const { rerender } = renderAtDetent("mid", {
      ...place,
      category: "Cafe",
      isOpen: false,
      openingHoursInfo: { status: { isOpen: false, isUnknown: true, text: "by appointment" } },
    } as Place);
    const peek = document.querySelector("[data-omx-peek]") as HTMLElement;
    expect(within(peek).getByText("unconfirmed")).toBeVisible();
    expect(within(peek).queryByText("closed")).toBeNull();
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MobileSheetContext.Provider
          value={{ detent: "mid", isExpanded: false, inSheet: true, snapTo: () => {} }}
        >
          <PlaceDetailContent
            place={{ ...place, category: "Cafe", isOpen: false } as Place}
            isLoading={false}
          />
        </MobileSheetContext.Provider>
      </QueryClientProvider>,
    );
    expect(within(peek).queryByText("closed")).toBeNull();
    expect(within(peek).queryByText("unconfirmed")).toBeNull();
  });
});

const placeWithPhoto = {
  id: "p2",
  name: "Photo Place",
  coordinates: [6.0839, 50.7753],
  photos: [{ url: "https://example.com/photo.jpg", source: "test-photos" } satisfies PlacePhoto],
} as unknown as Place;

describe("PlaceDetailContent photo hero per detent", () => {
  it("shows the photo hero when the same place expands from peek to mid", () => {
    const view = renderAtDetent("peek", placeWithPhoto);
    expect(screen.queryByTestId("place-photo-hero")).toBeNull();
    expect(screen.getByText("Photo Place")).toBeVisible();
    view.rerenderAtDetent("mid");
    expect(screen.getByTestId("place-photo-hero")).toBeVisible();
  });
});

// Harness for the mobile-sheet chrome bridge (useDetailChrome / DetailChromeContext):
// captures whatever PlaceDetailContent registers as the pinned header / docked
// footer into local state and renders both, so assertions can query them like
// any other part of the tree. Both live under the same QueryClientProvider as
// the main content, since the docked footer renders PlaceActionButtons, which
// needs it.
function ChromeHarness({
  detent,
  isExpanded,
}: {
  detent: "peek" | "mid" | "full";
  isExpanded: boolean;
}) {
  const [header, setHeader] = useState<ReactNode>(null);
  const [footer, setFooter] = useState<ReactNode>(null);
  return (
    <DetailChromeContext.Provider value={{ setHeader, setFooter }}>
      <div data-testid="chrome-header">{header}</div>
      <MobileSheetContext.Provider value={{ detent, isExpanded, inSheet: true, snapTo: () => {} }}>
        <PlaceDetailContent place={place} isLoading={false} />
      </MobileSheetContext.Provider>
      <div data-testid="chrome-footer">{footer}</div>
    </DetailChromeContext.Provider>
  );
}

function renderChrome(detent: "peek" | "mid" | "full", isExpanded: boolean) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <ChromeHarness detent={detent} isExpanded={isExpanded} />
    </QueryClientProvider>,
  );
  return {
    ...utils,
    rerenderWith: (nextDetent: "peek" | "mid" | "full", nextIsExpanded: boolean) =>
      utils.rerender(
        <QueryClientProvider client={client}>
          <ChromeHarness detent={nextDetent} isExpanded={nextIsExpanded} />
        </QueryClientProvider>,
      ),
  };
}

describe("PlaceDetailContent mobile-sheet chrome bridge", () => {
  it("keeps pinned chrome and action accessibility in sync with expansion and scroll", () => {
    sentinelState.passed = true;
    const view = renderChrome("mid", false);
    const header = () => within(screen.getByTestId("chrome-header"));
    const footer = () => within(screen.getByTestId("chrome-footer"));
    const absent = () => {
      expect(header().queryByText("Test Place")).toBeNull();
      expect(footer().queryByText("directions")).toBeNull();
      expect(view.container.querySelector("[inert]")).toBeNull();
    };
    const docked = () => {
      expect(header().getByText("Test Place")).toBeVisible();
      expect(footer().getByText("directions")).toBeVisible();
      const inline = view.container.querySelector("[inert]");
      expect(inline).not.toBeNull();
      expect(within(inline as HTMLElement).getByText("directions")).toBeInTheDocument();
    };
    try {
      absent();
      view.rerenderWith("full", true);
      docked();
      sentinelState.passed = false;
      view.rerenderWith("full", true);
      absent();
      sentinelState.passed = true;
      view.rerenderWith("full", true);
      docked();
      view.rerenderWith("mid", false);
      absent();
    } finally {
      view.unmount();
      sentinelState.passed = false;
    }
  });
});

function renderPlace(p: Place) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MobileSheetContext.Provider
        value={{ detent: "mid", isExpanded: false, inSheet: true, snapTo: () => {} }}
      >
        <PlaceDetailContent place={p} isLoading={false} />
      </MobileSheetContext.Provider>
    </QueryClientProvider>,
  );
}

describe("PlaceDetailContent brand header", () => {
  // Regression coverage: the header used to gate on `place.brand?.wikidata`
  // alone, which Overture populates but a pure-OSM place never carries: the
  // default for a self-hoster without Overture ingested, and the only path
  // for network:/operator: identities. It must use the same
  // brand:>network:>operator: precedence the pin and the list row use.
  it("shows a logo for a place whose only identity is operator:wikidata (no Overture place.brand)", () => {
    mockUseBrandDetail.mockReturnValue({ data: { logoFile: "Q-Park logo.svg" } });
    mockUseBrandLogoAttribution.mockReturnValue({
      data: {
        logoFile: "Q-Park logo.svg",
        url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Logo.svg",
        source: "wikimedia-commons",
        author: "Logo creator",
        licensing: licensingFromDeclaration(
          "CC BY 4.0",
          "https://creativecommons.org/licenses/by/4.0/",
        ),
        pageUrl: "https://commons.wikimedia.org/wiki/File:Logo.svg",
      },
    });
    const osmPlace = {
      id: "p-op",
      name: "Q-Park Neumarkt",
      coordinates: [6.0839, 50.7753],
      osmTags: { "operator:wikidata": "Q1127798" },
    } as unknown as Place;

    renderPlace(osmPlace);

    const logo = screen.getByAltText("Q-Park Neumarkt");
    const title = screen.getByRole("heading", { name: "Q-Park Neumarkt" });
    expect(logo.parentElement?.contains(title)).toBe(true);
    expect(logo.parentElement).not.toHaveTextContent("Logo creator");
    expect(logo.parentElement?.parentElement).toHaveTextContent("Logo creator");
  });

  it("shows a logo for a place whose only identity is network:wikidata (EV charging)", () => {
    mockUseBrandDetail.mockReturnValue({ data: { logoFile: "Ionity logo.svg" } });
    mockUseBrandLogoAttribution.mockReturnValue({
      data: {
        logoFile: "Ionity logo.svg",
        url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Logo.svg",
        source: "wikimedia-commons",
        author: "Logo creator",
        licensing: licensingFromDeclaration(
          "CC BY 4.0",
          "https://creativecommons.org/licenses/by/4.0/",
        ),
        pageUrl: "https://commons.wikimedia.org/wiki/File:Logo.svg",
      },
    });
    const osmPlace = {
      id: "p-net",
      name: "Ionity Charger",
      coordinates: [6.0839, 50.7753],
      osmTags: { "network:wikidata": "Q42717773" },
    } as unknown as Place;

    renderPlace(osmPlace);

    expect(screen.getByAltText("Ionity Charger")).toBeInTheDocument();
  });

  it("renders the plain title, unchanged, for a place with no brand identity at all", () => {
    renderPlace(place);
    expect(screen.getByText("Test Place")).toBeInTheDocument();
    expect(screen.queryByRole("img")).toBeNull();
  });
});

describe("persistent header attribution", () => {
  it("shares the offline place credit across the header and tab, restoring it if the map disappears", () => {
    const contributors = offlineMapCredits([{ manifest: { attribution: ["Town survey"] } }]);
    // Both the basemap and the selected pin contribute the same OSM licence.
    const map = projectAttributionPresentations(
      [...contributors, OPENSTREETMAP_ATTRIBUTION].map((credit) =>
        buildAttributionPresentation(credit, "map"),
      ),
    );
    const { container } = renderAtDetent("peek", { ...place, contributors });
    const osm = () => screen.queryByRole("link", { name: "OpenStreetMap contributors" });
    const credits = () => screen.queryByRole("button", { name: "attributions" });
    expect(osm()).toHaveAttribute("href", OPENSTREETMAP_ATTRIBUTION.url);
    expect(container.querySelector("[data-omx-peek] [data-attribution-row]")).toBeNull();
    expect(screen.getByText("Town survey").closest("[data-attribution-row]")).toContainElement(
      credits(),
    );
    try {
      // The visible names match, but the map lacks the offline style's terms.
      const partial = {
        ...map,
        details: map.details.filter((entry) => entry.attribution?.sourceId !== "openmaptiles"),
      };
      act(() => useVisibleMapCredits.setState({ credits: partial }));
      expect(osm()).toBeNull();
      expect(credits()).toBeVisible();
      act(() => useVisibleMapCredits.setState({ credits: map }));
      expect(osm()).toBeNull();
      expect(screen.queryByText("Town survey")).toBeNull();
      expect(credits()).toBeNull();
    } finally {
      act(() => useVisibleMapCredits.setState({ credits: null }));
    }
    expect(osm()).toBeVisible();
    expect(screen.getByText("Town survey")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "attributions" }));
    expect(within(screen.getByRole("dialog")).getByText("Town survey")).toBeVisible();
  });

  it("updates the shared footer with the active tab and keeps a required notice in the header", () => {
    const osm = OPENSTREETMAP_ATTRIBUTION;
    const required = {
      sourceId: "provider",
      name: "Provider",
      attributionText: "Place by Provider",
    };
    const { container } = renderAtDetent("full", {
      ...place,
      ids: {},
      address: "Market Square 2",
      wikipediaExtract: "A local shop.",
      fieldContributors: {
        name: [osm, required],
        coordinates: [osm],
        address: [{ sourceId: "addresses", name: "Address book" }],
        wikipediaExtract: [{ sourceId: "history", name: "Town history" }],
      },
    } as Place);
    const header = container.querySelector("[data-omx-peek]") as HTMLElement;
    const footer = () =>
      screen.getByRole("button", { name: "attributions" }).closest("[data-attribution-row]");
    expect(within(header).getByText("Place by Provider")).toBeVisible();
    expect(footer()).toContainElement(
      screen.getByRole("link", { name: "OpenStreetMap contributors" }),
    );
    expect(footer()).toHaveTextContent("Address book");
    fireEvent.click(screen.getByRole("tab", { name: "info" }));
    expect(screen.queryByText("Address book")).toBeNull();
    expect(footer()).toHaveTextContent("Town history");
    expect(footer()).toContainElement(
      screen.getByRole("link", { name: "OpenStreetMap contributors" }),
    );
    expect(within(header).getByText("Place by Provider")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "attributions" }));
    const details = within(screen.getByRole("dialog"));
    expect(details.getByText("Town history")).toBeVisible();
    expect(details.queryByText("Address book")).toBeNull();
  });

  const receipt = (name: string) => ({ sourceId: name, name, url: `https://example.com/${name}` });
  const headerPlace = {
    ...place,
    category: "Cafe",
    rating: 4,
    reviewCount: 2,
    openingHoursInfo: { status: { isOpen: true }, isAlwaysOpen: true, weekBitmap: "" },
    fieldContributors: {
      name: [receipt("Name supplier")],
      category: [receipt("Category supplier")],
      openingHoursInfo: [receipt("Hours supplier")],
      rating: [receipt("Fallback rating")],
      reviewCount: [receipt("Fallback count")],
    },
  } as Place;

  it("keeps aggregate and header field receipts available outside Reviews", () => {
    aggregateState.data = { stars: 1.25, count: 1, contributors: [receipt("Mangrove capture")] };
    renderAtDetent("mid", headerPlace);
    fireEvent.click(screen.getByRole("tab", { name: "info" }));
    const footer = screen.getByRole("button", { name: "attributions" });
    expect(footer.closest("[data-omx-peek]")).toBeNull();
    expect(screen.getAllByRole("button", { name: "attributions" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "attributions" }));
    const dialog = screen.getByRole("dialog");
    for (const name of ["Name supplier", "Category supplier", "Hours supplier", "Mangrove capture"])
      expect(within(dialog).getByText(name)).toBeVisible();
    expect(within(dialog).queryByText("Fallback rating")).toBeNull();
  });

  it("credits fallback rating fields only when those values are displayed", () => {
    renderAtDetent("mid", headerPlace);
    fireEvent.click(screen.getByRole("tab", { name: "info" }));
    fireEvent.click(screen.getByRole("button", { name: "attributions" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Fallback rating")).toBeVisible();
    expect(within(dialog).getByText("Fallback count")).toBeVisible();
  });

  it("does not add hidden rating receipts at peek", () => {
    aggregateState.data = { stars: 1.25, count: 1, contributors: [receipt("Hidden aggregate")] };
    renderAtDetent("peek", headerPlace);
    fireEvent.click(screen.getByRole("tab", { name: "info" }));
    fireEvent.click(screen.getByRole("button", { name: "attributions" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Name supplier")).toBeVisible();
    expect(within(dialog).queryByText("Hidden aggregate")).toBeNull();
    expect(within(dialog).queryByText("Fallback rating")).toBeNull();
  });
});

describe("address header locality", () => {
  const addressPlace: Place = {
    ...place,
    name: "Jakobstraße 45b",
    category: "Address",
    address: "Jakobstraße 45b, 52064 Aachen",
    addressEvidence: {
      source: "maptiler",
      method: "provider-address",
      components: { postcode: " 52064 ", municipality: " Aachen " },
    },
  };
  it.each(["peek", "mid", "full"] as const)(
    "shows postcode and city directly under the address at %s",
    (detent) => {
      renderAtDetent(detent, addressPlace);
      const subtitle = screen.getByText("52064 Aachen");
      expect(screen.getByText("Jakobstraße 45b").nextElementSibling).toBe(subtitle);
      expect(subtitle.closest("[data-omx-peek]")).not.toBeNull();
    },
  );
  it.each([
    [{ town: "Town", postcode: "12345" }, "12345 Town"],
    [{ village: "Village" }, "Village"],
    [{ postcode: "12345" }, "12345"],
  ] as const)("supports partial and rural locality %j", (components, expected) => {
    renderAtDetent("peek", {
      ...addressPlace,
      addressEvidence: { source: "maptiler", method: "provider-address", components },
    });
    expect(screen.getByText(expected)).toBeVisible();
  });
  it("does not show address locality for POIs or empty evidence", () => {
    const view = renderAtDetent("peek", { ...addressPlace, category: "Cafe" });
    expect(screen.queryByText("52064 Aachen")).toBeNull();
    view.unmount();
    renderAtDetent("peek", { ...addressPlace, addressEvidence: undefined });
    expect(screen.queryByText("52064 Aachen")).toBeNull();
  });
  it("shows the locality beneath the desktop title", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <PlaceDetailContent place={addressPlace} isLoading={false} />
      </QueryClientProvider>,
    );
    expect(screen.getByText("Jakobstraße 45b").nextElementSibling).toBe(
      screen.getByText("52064 Aachen"),
    );
  });
  it("keeps the city visible when its name is part of the street name", () => {
    renderAtDetent("peek", {
      ...addressPlace,
      name: "Berliner Straße 10",
      addressEvidence: {
        source: "maptiler",
        method: "provider-address",
        components: { city: "Berlin" },
      },
    });
    expect(screen.getByText("Berlin")).toBeVisible();
  });
  it("does not repeat a locality already in a street-level full-address title", () => {
    renderAtDetent("peek", { ...addressPlace, name: "Jakobstraße 45b, 52064 Aachen" });
    expect(screen.queryByText("52064 Aachen")).toBeNull();
  });
  it("credits a derived locality's own supplier in the header", () => {
    renderAtDetent("peek", {
      ...addressPlace,
      addressLocality: "52064 Aachen",
      fieldContributors: {
        name: [{ sourceId: "name", name: "Name source" }],
        addressLocality: [{ sourceId: "locality", name: "Locality source" }],
      },
    } as Place);
    fireEvent.click(screen.getByRole("tab", { name: "info" }));
    fireEvent.click(screen.getByRole("button", { name: "attributions" }));
    expect(within(screen.getByRole("dialog")).getByText("Locality source")).toBeVisible();
  });
});
it("shares the transit stop name supplier in the stop panel footer", () => {
  renderAtDetent("mid", {
    ...place,
    rawCategory: "transit_stop",
    fieldContributors: { name: [{ sourceId: "station", name: "Station gazetteer" }] },
  } as Place);
  expect(screen.getByText("Station gazetteer").closest("[data-attribution-row]")).toContainElement(
    screen.getByRole("button", { name: "attributions" }),
  );
});
