import type { Place } from "@openmapx/core";
import {
  createPlace,
  useCategorySearchStore,
  useDirectionsStore,
  useHotelSearchStore,
  useMapClickStore,
  useOpeningHoursStore,
  usePlaceStore,
} from "@openmapx/core";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { act, cleanup, render } from "@testing-library/react";
import type { ReactElement } from "react";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RouteOptions } from "@/components/panels/directions/RouteOptions";
import { TransitDetailsView } from "@/components/panels/directions/TransitDetailsView";
import { HotelCompareList } from "@/components/panels/place/HotelCompareList";
import { HotelRateOptions } from "@/components/panels/place/HotelRateOptions";
import { HotelSearchControls } from "@/components/panels/place/HotelSearchControls";
import { PlaceActionButtons } from "@/components/panels/place/PlaceActionButtons";
import { PlaceCitySections } from "@/components/panels/place/PlaceCitySections";
import { CategoryFilterBar } from "@/components/search/CategoryFilterBar";
import { createFakeMap } from "@/test";
import { createQueryWrapper } from "@/test/query";

const fake = createFakeMap({ styleLoaded: true });
const mapContextValue = {
  mapRef: { current: fake.map },
  mapReady: true,
  styleVersion: 0,
  fitBounds: vi.fn(),
  flyTo: vi.fn(),
};

vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => mapContextValue,
}));
vi.mock("@/integration-api/overlay/useRenderedMapAttributions", () => ({
  useRenderedMapAttributions: vi.fn(),
}));
vi.mock("@/integration-api/runtime/useDateTimeFormat", () => ({
  useDateTimeFormat: () => ({
    time: (v: string | number | Date) => String(v),
    date: (v: string | number | Date) => String(v),
    dateTime: (v: string | number | Date) => String(v),
  }),
}));
vi.mock("@openmapx/integration-framework/react", () => {
  const registry = {};
  return { useIntegrationRegistry: () => registry };
});
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
}));
vi.mock("@/lib/useInView", () => ({
  useInView: () => [() => {}, true],
}));
vi.mock("@/hooks/usePlaceEnrichment", () => ({
  usePlaceEnrichment: () => ({
    selectWithEnrichment: vi.fn(),
    cancelEnrichment: vi.fn(),
  }),
}));
vi.mock("@/components/auth/AuthDialog", () => ({
  AuthDialog: () => null,
}));
vi.mock("@/components/panels/saved/SavePlaceDialog", () => ({
  SavePlaceDialog: () => null,
}));
vi.mock("@/components/panels/directions/TransitRouteView", () => ({
  LegRemarks: () => null,
  LiveStopRow: () => null,
  LiveStopTime: () => null,
  TransitEmissionsBadge: () => null,
  TransitLiveBadge: () => null,
}));
vi.mock("@/components/panels/transit/LegAlerts", () => ({ LegAlerts: () => null }));
vi.mock("@/components/panels/transit/RouteBadge", () => ({ RouteBadge: () => null }));
vi.mock("@/components/panels/transit/TransitLegStops", () => ({ TransitLegStops: () => null }));
vi.mock("@/components/panels/directions/TransitTransferSummary", () => ({
  TransitTransferSummary: () => null,
}));
vi.mock("@/components/panels/transit/TripDetailView", () => ({ TripDetailView: () => null }));
vi.mock("@/components/ui/AttributionStrip", () => ({ AttributionStrip: () => null }));

vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    useDataSources: () => ({ data: { sources: [] } }),
    useTransitRoute: () => ({ data: undefined }),
    useRouteStops: () => ({ data: undefined }),
    useSession: () => ({ data: null }),
    useIsSaved: () => ({ data: [] }),
    usePlaceDetails: () => ({ data: undefined, isFetching: false }),
    useCategorySearch: () => ({
      data: {
        results: [
          {
            id: "hotel-1",
            name: "Grand Hotel",
            coordinates: [8, 50],
            category: "hotel",
          },
        ],
      },
    }),
    useNeighborhoods: () => ({ data: { neighborhoods: [] } }),
    useDirections: () => ({ data: undefined }),
    useScheduledDirections: () => ({ data: undefined }),
    useEvDirections: () => ({ data: undefined }),
    useVehicles: () => ({ data: [] }),
    useOfficialBookingUrl: () => ({ data: undefined }),
    useTransitPlanningCapabilities: () => ({ data: undefined }),
    useRouteInGermany: () => ({ bothInGermany: false }),
    useExploreResults: () => ({ rawResults: [], dominantCategory: null }),
  };
});

import { localizedDuration, RouteLayer } from "./layers/RouteLayer";
import { TransitItineraryLayer } from "./layers/TransitItineraryLayer";
import { TransitRouteLayer } from "./layers/TransitRouteLayer";
import { MapClickHandler } from "./MapClickHandler";
import { MapStylePoiClickHandler } from "./MapStylePoiClickHandler";
import { WaypointMarkers } from "./WaypointMarkers";

const samplePlace: Place = createPlace({
  primaryScheme: "osm",
  ids: { osm: "node/1" },
  name: "Test Place",
  address: "Main St 1",
  coordinates: [8, 50],
  category: "hotel",
});

const sampleItinerary: TripItinerary = {
  duration: 1800,
  startTime: "2026-05-21T08:00:00Z",
  endTime: "2026-05-21T08:30:00Z",
  transfers: 0,
  walkDistance: 100,
  legs: [
    {
      mode: "rail",
      startTime: "2026-05-21T08:00:00Z",
      endTime: "2026-05-21T08:30:00Z",
      from: { name: "A", lat: 50, lng: 8 },
      to: { name: "B", lat: 50.1, lng: 8.1 },
      geometry: {
        type: "LineString",
        coordinates: [
          [8, 50],
          [8.1, 50.1],
        ],
      },
    },
  ],
};

function mountProfiled(id: string, ui: ReactElement) {
  let renders = 0;
  const Wrapper = createQueryWrapper();
  const view = render(
    <Wrapper>
      <Profiler
        id={id}
        onRender={() => {
          renders++;
        }}
      >
        {ui}
      </Profiler>
    </Wrapper>,
  );
  // Exclude initial mount from post-mount subscription counts.
  renders = 0;
  return {
    getRenders: () => renders,
    reset: () => {
      renders = 0;
    },
    unmount: () => view.unmount(),
  };
}

afterEach(() => {
  cleanup();
  usePlaceStore.setState({
    selectedPlace: null,
    activeRouteId: null,
    activeTripDep: null,
    transitMapFocus: null,
  });
  useMapClickStore.setState({ clickedLngLat: null });
  useDirectionsStore.getState().close();
  useDirectionsStore.setState({ mode: "driving", avoidHighways: false });
  useCategorySearchStore.getState().clearCategory();
  useOpeningHoursStore.getState().reset();
  useHotelSearchStore.setState({
    checkIn: "2026-06-01",
    checkOut: "2026-06-03",
    adults: 2,
    rooms: 1,
    currency: "EUR",
    guestNationality: "DE",
  });
});

describe("narrow Zustand store subscriptions", () => {
  it("isolates map and panel components from unrelated usePlaceStore updates", () => {
    const targets = [
      mountProfiled("MapStylePoiClickHandler", <MapStylePoiClickHandler />),
      mountProfiled("MapClickHandler", <MapClickHandler />),
      mountProfiled("TransitRouteLayer", <TransitRouteLayer />),
      mountProfiled(
        "TransitDetailsView",
        <TransitDetailsView
          itinerary={sampleItinerary}
          originLabel="A"
          destinationLabel="B"
          onBack={() => {}}
        />,
      ),
      mountProfiled("PlaceActionButtons", <PlaceActionButtons place={samplePlace} />),
    ];

    for (let i = 0; i < 20; i++) {
      act(() => {
        usePlaceStore
          .getState()
          .focusTransitMapFeature({ kind: "platform", id: `plat-${i}` }, { reveal: true });
      });
    }

    for (const target of targets) {
      expect(target.getRenders()).toBe(0);
    }

    // Relevant updates still trigger renders where subscribed.
    act(() => {
      useMapClickStore.getState().setClickedLngLat([8, 50]);
    });
    expect(targets[1]?.getRenders()).toBe(1);

    act(() => {
      usePlaceStore.getState().setSelectedPlace(samplePlace);
    });
    expect(useMapClickStore.getState().clickedLngLat).toBeNull();
    expect(targets[0]?.getRenders()).toBe(0); // action-only selector
    expect(targets[2]?.getRenders()).toBe(1); // selectedPlace?.id changed
    expect(targets[3]?.getRenders()).toBe(0); // action-only selector
    expect(targets[4]?.getRenders()).toBe(0); // action-only selector

    act(() => {
      usePlaceStore.getState().setActiveRouteId("route-42");
    });
    expect(targets[2]?.getRenders()).toBe(2);
  });

  it("isolates map and panel components from unrelated useDirectionsStore updates", () => {
    const routeLayer = mountProfiled("RouteLayer", <RouteLayer />);
    const waypointMarkers = mountProfiled("WaypointMarkers", <WaypointMarkers />);
    const transitItineraryLayer = mountProfiled("TransitItineraryLayer", <TransitItineraryLayer />);
    const placeActionButtons = mountProfiled(
      "PlaceActionButtons",
      <PlaceActionButtons place={samplePlace} />,
    );
    const routeOptions = mountProfiled("RouteOptions", <RouteOptions />);

    for (let i = 0; i < 20; i++) {
      act(() => {
        useDirectionsStore.getState().setWheelchairRequired(i % 2 === 0);
        useDirectionsStore.getState().setMaxTransfers(i % 4);
      });
    }

    expect(routeLayer.getRenders()).toBe(0);
    expect(waypointMarkers.getRenders()).toBe(0);
    expect(transitItineraryLayer.getRenders()).toBe(0);
    expect(placeActionButtons.getRenders()).toBe(0);
    expect(routeOptions.getRenders()).toBe(0);

    // Relevant updates still trigger renders.
    act(() => {
      useDirectionsStore.getState().open();
    });
    expect(waypointMarkers.getRenders()).toBe(1);
    expect(routeLayer.getRenders()).toBe(0);
    expect(transitItineraryLayer.getRenders()).toBe(0);

    act(() => {
      useDirectionsStore.getState().setWaypoint(0, [8, 50], "Start");
    });
    expect(waypointMarkers.getRenders()).toBe(2);
    expect(routeLayer.getRenders()).toBe(1);
    expect(transitItineraryLayer.getRenders()).toBe(0);

    act(() => {
      useDirectionsStore.getState().setAvoidHighways(true);
    });
    expect(routeOptions.getRenders()).toBe(1);

    act(() => {
      useDirectionsStore.getState().setMode("transit");
      useDirectionsStore.getState().setTransitItineraries([sampleItinerary]);
    });
    expect(transitItineraryLayer.getRenders()).toBe(1);
    expect(placeActionButtons.getRenders()).toBe(0);
  });

  it("isolates PlaceCitySections from category list hover churn", () => {
    const citySections = mountProfiled(
      "PlaceCitySections",
      <PlaceCitySections place={samplePlace} onNavigateToInfo={() => {}} />,
    );

    for (let i = 0; i < 20; i++) {
      act(() => {
        useCategorySearchStore.getState().setHoveredCategoryPlaceId(`place-${i}`);
      });
    }

    expect(citySections.getRenders()).toBe(0);
  });

  it("isolates hotel controls from unrelated useHotelSearchStore fields", () => {
    const compareList = mountProfiled(
      "HotelCompareList",
      <HotelCompareList place={samplePlace} providers={[]} />,
    );
    const searchControls = mountProfiled("HotelSearchControls", <HotelSearchControls />);
    const rateOptions = mountProfiled(
      "HotelRateOptions",
      <HotelRateOptions defaultCurrency="EUR" />,
    );

    for (let i = 0; i < 10; i++) {
      act(() => {
        useHotelSearchStore.getState().setCurrency(i % 2 === 0 ? "USD" : "GBP");
        useHotelSearchStore.getState().setGuestNationality(i % 2 === 0 ? "US" : "GB");
      });
    }
    expect(compareList.getRenders()).toBe(0);
    expect(searchControls.getRenders()).toBe(0);
    expect(rateOptions.getRenders()).toBeGreaterThan(0);

    rateOptions.reset();
    for (let i = 0; i < 10; i++) {
      act(() => {
        useHotelSearchStore.getState().setAdults((i % 4) + 1);
      });
    }
    expect(rateOptions.getRenders()).toBe(0);
    expect(compareList.getRenders()).toBeGreaterThan(0);
    expect(searchControls.getRenders()).toBeGreaterThan(0);
  });

  it("keeps CategoryFilterBar reactive to opening-hours filter updates", () => {
    useCategorySearchStore.setState({ activeCategory: "restaurants" });
    const filterBar = mountProfiled("CategoryFilterBar", <CategoryFilterBar />);

    act(() => {
      useOpeningHoursStore.getState().setOpeningHoursFilter("open_now");
    });
    expect(filterBar.getRenders()).toBe(1);
  });
});

describe("localizedDuration cached Intl.NumberFormat parity", () => {
  function referenceLocalizedDuration(seconds: number, locale: string): string {
    if (seconds < 60) {
      return new Intl.NumberFormat(locale, {
        style: "unit",
        unit: "second",
        unitDisplay: "short",
      }).format(Math.round(seconds));
    }
    const minutes = Math.round(seconds / 60);
    const minuteFormat = new Intl.NumberFormat(locale, {
      style: "unit",
      unit: "minute",
      unitDisplay: "short",
    });
    if (minutes < 60) return minuteFormat.format(minutes);
    const hours = Math.floor(minutes / 60);
    const remainder = minutes % 60;
    const hourText = new Intl.NumberFormat(locale, {
      style: "unit",
      unit: "hour",
      unitDisplay: "short",
    }).format(hours);
    return remainder === 0 ? hourText : `${hourText} ${minuteFormat.format(remainder)}`;
  }

  it("matches uncached Intl.NumberFormat across locales and edge durations", () => {
    const locales = ["en", "de", "fr", "es", "ja"];
    // Seconds (< 60s) and minute boundaries (0, 1, 59, 60, 61, 125 min).
    const durationsSeconds = [0, 1, 29, 59, 60, 61, 3540, 3600, 3660, 7500, 10800];

    for (const locale of locales) {
      for (const seconds of durationsSeconds) {
        expect(localizedDuration(seconds, locale)).toBe(
          referenceLocalizedDuration(seconds, locale),
        );
      }
    }
  });

  it("evicts safely past the bounded cache limit without parity drift", () => {
    const locales = [
      "en",
      "en-US",
      "en-GB",
      "en-AU",
      "en-CA",
      "en-NZ",
      "en-IE",
      "en-SG",
      "de",
      "de-DE",
      "de-AT",
      "de-CH",
      "fr",
      "fr-FR",
      "fr-CA",
      "fr-CH",
      "fr-BE",
      "es",
      "es-ES",
      "es-MX",
      "es-AR",
      "es-CO",
      "it",
      "it-IT",
      "nl",
      "nl-NL",
      "nl-BE",
      "pt",
      "pt-PT",
      "pt-BR",
      "pl",
      "sv",
      "da",
      "nb",
      "fi",
      "cs",
      "hu",
      "ro",
      "tr",
      "ja",
      "ko",
      "zh-CN",
      "zh-TW",
    ];
    for (const locale of locales) {
      for (const seconds of [30, 600, 7500]) {
        expect(localizedDuration(seconds, locale)).toBe(
          referenceLocalizedDuration(seconds, locale),
        );
      }
    }
  });

  it("clears cached formatters when Intl.NumberFormat is replaced and restored", () => {
    const originalNumberFormat = Intl.NumberFormat;
    const baseline = localizedDuration(30, "en");
    let customCtorCalls = 0;

    class StubNumberFormat {
      private readonly unit: string;

      constructor(_locale?: Intl.LocalesArgument, options?: Intl.NumberFormatOptions) {
        customCtorCalls += 1;
        this.unit = options?.unit ?? "unknown";
      }

      format(value: number): string {
        return `stub:${value}:${this.unit}`;
      }
    }

    try {
      Intl.NumberFormat = StubNumberFormat as unknown as typeof Intl.NumberFormat;
      expect(localizedDuration(30, "en")).toBe("stub:30:second");
      expect(localizedDuration(45, "en")).toBe("stub:45:second");
      expect(customCtorCalls).toBe(1);
    } finally {
      Intl.NumberFormat = originalNumberFormat;
    }

    expect(localizedDuration(30, "en")).toBe(baseline);
  });
});
