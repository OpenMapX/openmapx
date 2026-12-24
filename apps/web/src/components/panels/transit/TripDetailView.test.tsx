import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TripDetailView } from "./TripDetailView";

vi.mock("@/integration-api/runtime/useDateTimeFormat", () => ({
  useDateTimeFormat: () => ({
    time: (v: string | number | Date) => String(v),
    date: (v: string | number | Date) => String(v),
    dateTime: (v: string | number | Date) => String(v),
  }),
}));

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (namespace: string) => (key: string) => {
    if (namespace === "common") {
      return (
        {
          back: "Back",
          data: "Data",
          dataSources: "Data sources",
          retry: "Retry",
        }[key] ?? key
      );
    }
    return (
      {
        airConditioning: "Air conditioning",
        bikeSpaces: "Bike spaces",
        firstClassSeats: "First class seats",
        formation: "Formation",
        formationShort: "Formation short",
        lowFloorAccess: "Low-floor access",
        occupancy: "Occupancy",
        occupancyForecast: "Forecast",
        operator: "Operator",
        operatorCode: "Operator code",
        platform: "Platform",
        seats: "Seats",
        secondClassSeats: "Second class seats",
        stops: "Stops",
        toilet: "Toilet",
        trainNumber: "Train number",
        vehicle: "Vehicle",
        vehicleCount: "Vehicle count",
        wheelchairSpaces: "Wheelchair spaces",
      }[key] ?? key
    );
  },
}));

const secondaryJourney = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));

vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  routeColor: (route?: { color?: string | null; mode?: string }, fallback?: string) =>
    route?.color
      ? `#${String(route.color).replace(/^#/, "")}`
      : ((route?.mode === "rail" ? "#0055aa" : undefined) ?? fallback),
  useRouteAlerts: () => ({ data: [], attributions: [] }),
  useVehicleJourney: () =>
    secondaryJourney.current ?? {
      attributions: [
        {
          sourceId: "otdch",
          name: "OpenTransportData Switzerland",
          url: "https://opentransportdata.swiss",
          licensing: licensingFromDeclaration("Terms", undefined, "OpenTransportData Switzerland"),
        },
      ],
      data: {
        contributors: [{ sourceId: "otdch", name: "OpenTransportData Switzerland" }],
        serviceInfo: {
          contributors: [{ sourceId: "otdch", name: "OpenTransportData Switzerland" }],
          operatorName: "Swiss Federal Railways SBB",
          trainNumber: "IC6-419",
          operatorParticipantRef: "SBBP",
          occupancySource: "opentransportdata.swiss/occupancy-forecast",
        },
        formationDetails: {
          shortFormation: "A-B",
          vehicleCount: 2,
          seats: 520,
          operatorCode: "SBBP",
          vehicles: [
            {
              id: "vehicle-1",
              typeCode: "IC2000",
              order: 1,
              seatsFirstClass: 80,
              seatsSecondClass: 180,
              bikeSpaces: 4,
              wheelchairSpaces: 2,
              hasAirConditioning: true,
              hasLowFloorAccess: true,
              hasToilet: true,
            },
          ],
        },
        stops: [
          { name: "Bern", scheduledDeparture: "2025-02-03T14:47:00Z", platform: "10" },
          { name: "Thun", scheduledArrival: "2025-02-03T15:20:00Z", platform: "3" },
        ],
      },
      isError: false,
      isLoading: false,
      refetch: vi.fn(),
    },
}));

vi.mock("@/components/ui/AttributionStrip", () => ({
  AttributionStrip: ({ attributions }: { attributions: Array<{ name: string }> }) => (
    <div data-testid="attribution-strip">{attributions.map((a) => a.name).join(" · ")}</div>
  ),
}));

vi.mock("./AlertsBanner", () => ({
  AlertsBanner: () => <div>Alerts</div>,
}));

vi.mock("./RemarkChip", () => ({
  RemarkChip: ({ remark }: { remark: { text: string } }) => <div>{remark.text}</div>,
}));

vi.mock("./RouteBadge", () => ({
  RouteBadge: ({ shortName }: { shortName?: string }) => <div>{shortName}</div>,
}));

describe("TripDetailView", () => {
  it("renders Swiss service metadata and train formation details", () => {
    const markup = renderToStaticMarkup(
      <TripDetailView
        departure={{
          tripId: "otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA",
          tripIds: ["otdch:2025-02-03|ojp-92-12-_-j25-1-419-TA"],
          providers: ["otdch"],
          route: {
            id: "otdch:ojp:91006:H",
            shortName: "IC6",
            longName: "Thun",
            mode: "rail",
            color: "DF2027",
          },
          headsign: "Thun",
          scheduledAt: "2025-02-03T14:47:00Z",
          platform: "10",
          scheduledPlatform: "9",
          remarks: [{ text: "Bike spaces limited", type: "info" }],
        }}
        onBack={() => {}}
      />,
    );

    expect(markup).toContain("Swiss Federal Railways SBB");
    expect(markup).toContain("9 → 10");
    expect(markup).toContain("IC6-419");
    expect(markup).toContain("SBBP");
    expect(markup).toContain("Forecast");
    expect(markup).toContain("Formation");
    expect(markup).toContain("A-B");
    expect(markup).toContain("IC2000 #1");
    expect(markup).toContain("80 First class seats");
    expect(markup).toContain("180 Second class seats");
    expect(markup).toContain("4 Bike spaces");
    expect(markup).toContain("2 Wheelchair spaces");
    expect(markup).toContain("Air conditioning");
    expect(markup).toContain("Low-floor access");
    expect(markup).toContain("Toilet");
    expect(markup).toContain("Bern");
    expect(markup).toContain("Thun");
    expect(markup).toContain("OpenTransportData Switzerland");
  });
});

it("credits secondary forecast metadata with an empty parent and envelope receipt", () => {
  secondaryJourney.current = {
    attributions: [],
    data: {
      contributors: [],
      serviceInfo: {
        occupancy: "high",
        occupancySource: "opentransportdata.swiss/occupancy-forecast",
        contributors: [
          { sourceId: "forecast", name: "Original forecast", notes: "Original notice" },
        ],
      },
      stops: [],
    },
    isLoading: false,
    isError: false,
  };
  try {
    const markup = renderToStaticMarkup(
      <TripDetailView
        departure={{
          contributors: [],
          tripId: "otdch:trip",
          providers: ["otdch"],
          route: { id: "otdch:route", shortName: "IC6", longName: "Thun", mode: "rail" },
          headsign: "Thun",
          scheduledAt: "2025-02-03T14:47:00Z",
        }}
        onBack={() => {}}
      />,
    );
    expect(markup).toContain("Forecast");
    expect(markup).toContain("Original forecast");
    expect(markup).not.toContain("OpenTransportData Switzerland");
  } finally {
    secondaryJourney.current = null;
  }
});

it("shows the departure's train number while the trip lookup has none", () => {
  secondaryJourney.current = {
    attributions: [],
    data: { contributors: [], stops: [] },
    isLoading: false,
    isError: false,
  };
  try {
    const markup = renderToStaticMarkup(
      <TripDetailView
        departure={{
          tripId: "oebb:trip",
          providers: ["oebb"],
          route: { id: "oebb:s11", shortName: "S11", longName: "DB", mode: "rail" },
          headsign: "Bergisch Gladbach",
          scheduledAt: "2026-10-31T17:08:00Z",
          serviceInfo: { trainNumber: "33192" },
        }}
        onBack={() => {}}
      />,
    );
    expect(markup).toContain("Train number");
    expect(markup).toContain("33192");
    expect(markup).toContain("stopDetailsLater");
  } finally {
    secondaryJourney.current = null;
  }
});

it("names cancellation in a stop row so it is available to screen readers", () => {
  secondaryJourney.current = {
    data: {
      stops: [{ name: "Skipped stop", scheduledDeparture: "2026-11-06T08:44:00Z", canceled: true }],
    },
    isLoading: false,
    isError: false,
  };
  try {
    const markup = renderToStaticMarkup(
      <TripDetailView
        departure={{
          tripId: "bus-21",
          route: { id: "21", shortName: "21", longName: "Bus 21", mode: "bus" },
          headsign: "Palenberg",
          scheduledAt: "2026-11-06T08:44:00Z",
          providers: [],
        }}
        onBack={() => {}}
      />,
    );
    expect(markup).toContain(">canceled<");
  } finally {
    secondaryJourney.current = null;
  }
});

it.each([true, false])(
  "keeps a partial stop list distinct from an empty answer (has rows: %s)",
  (hasRows) => {
    secondaryJourney.current = {
      freshness: { isPartial: true },
      data: {
        stops: hasRows
          ? [
              {
                name: "Bern",
                scheduledDeparture: "2025-02-03T14:47:00Z",
                scheduledPlatform: "8",
                platform: "10",
              },
            ]
          : [],
      },
      refetch: vi.fn(),
    };
    try {
      const markup = renderToStaticMarkup(
        <TripDetailView
          departure={{
            tripId: "otdch:trip",
            providers: ["otdch"],
            route: { id: "otdch:route", shortName: "IC6", longName: "Thun", mode: "rail" },
            headsign: "Thun",
            scheduledAt: "2025-02-03T14:47:00Z",
          }}
          onBack={() => {}}
        />,
      );
      expect(markup).toContain("partialStops");
      expect(markup).toContain("Retry");
      expect(markup).not.toContain("stopSequenceNotAvailable");
      if (hasRows) {
        expect(markup).toContain("Bern");
        expect(markup).toContain("8 → 10");
      }
    } finally {
      secondaryJourney.current = null;
    }
  },
);
