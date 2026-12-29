import type { Place } from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { nth } from "@/test";
import { TransitDetailsView } from "./TransitDetailsView";
import { TransitLegTimeline } from "./TransitLegTimeline";

vi.mock("@/integration-api/runtime/useDateTimeFormat", () => ({
  useDateTimeFormat: () => ({
    time: (v: string | number | Date) => String(v),
    date: (v: string | number | Date) => String(v),
    dateTime: (v: string | number | Date) => String(v),
  }),
}));

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) => {
    if (namespace === "directions" && key === "transitDuration") {
      return `${String(values?.duration ?? "")}`;
    }
    if (namespace === "directions" && key === "walkDuration") {
      return `${String(values?.duration ?? "")}`;
    }
    if (namespace === "directions" && key === "transfers") {
      return `${String(values?.count ?? 0)} transfer`;
    }
    if (namespace === "directions" && key === "walkDistance") {
      return `${String(values?.distance ?? "")} walk`;
    }
    if (namespace === "directions" && key === "fareApprox") return `~${String(values?.amount)}`;
    if (namespace === "common" && key === "dataSources") return "Data sources";
    return key;
  },
}));

// importOriginal so the real tzOffsetLabel runs: a wholesale mock without it
// silently omits tzOffsetLabel, which passed only because destinationTimeZone
// defaulted to null in every existing spec here and short-circuited before
// tzOffsetLabel was ever called.
vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    viewerTimeZone: () => "UTC",
    formatMeasurementDistance: (d: number) => `${d} m`,
    formatOverviewDistance: (d: number) => `${d} m`,
    formatDuration: (d: number) => `${d}s`,
    geocodeStopAsPlace: vi.fn().mockResolvedValue(null),
    PANEL: { PLACE_CARD: "PLACE_CARD" },
    usePlaceStore: (selector?: (s: unknown) => unknown) => {
      const storeState = { setSelectedPlace: vi.fn() };
      return selector ? selector(storeState) : storeState;
    },
    useSidebarStore: Object.assign(() => ({}), {
      getState: () => ({ openDetail: vi.fn() }),
    }),
  };
});

vi.mock("@/components/panels/directions/TransitRouteView", () => ({
  LegRemarks: () => null,
  LiveStopRow: ({
    time,
    children,
  }: {
    children: React.ReactNode;
    time: { scheduledAt?: string; expectedAt?: string };
  }) => (
    <>
      {children}
      <span>{time.expectedAt ?? time.scheduledAt}</span>
    </>
  ),
  TransitEmissionsBadge: () => null,
  TransitLiveBadge: () => null,
}));

vi.mock("@/components/panels/transit/LegAlerts", () => ({
  LegAlerts: () => null,
}));

vi.mock("@/components/panels/transit/RouteBadge", () => ({
  RouteBadge: ({ shortName }: { shortName?: string }) => <span>{shortName}</span>,
}));

vi.mock("@/components/panels/transit/TransitLegStops", () => ({
  TransitLegStops: () => null,
}));

vi.mock("@/components/panels/directions/TransitTransferSummary", () => ({
  TransitTransferSummary: ({ walkSeconds }: { walkSeconds: number }) => (
    <div data-testid="change">{walkSeconds}</div>
  ),
}));

vi.mock("@/components/panels/transit/TripDetailView", () => ({
  TripDetailView: () => null,
}));

vi.mock("@/components/ui/AttributionStrip", () => ({
  AttributionStrip: ({
    attributions,
    variant,
  }: {
    attributions: Array<{ sourceId: string; name: string }> | null | undefined;
    variant?: string;
  }) => {
    if (!attributions || attributions.length === 0) return null;
    return (
      <div data-testid={`attribution-strip-${variant ?? "inline"}`}>
        {attributions.map((a) => a.sourceId).join(",")}
      </div>
    );
  },
}));

const enrichment = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock("@/hooks/usePlaceEnrichment", () => ({
  usePlaceEnrichment: () => ({
    selectWithEnrichment: enrichment.select,
    cancelEnrichment: vi.fn(),
  }),
}));

vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ flyTo: vi.fn() }),
}));

const ATTR_DELFI: Attribution = { sourceId: "de_DELFI", name: "DELFI" };
const ATTR_SBB: Attribution = { sourceId: "ch_SBB", name: "SBB" };

function makeItinerary(legAttrs: Array<Attribution[] | undefined>): TripItinerary {
  return {
    duration: 3600,
    startTime: "2026-05-21T08:00:00Z",
    endTime: "2026-05-21T09:00:00Z",
    transfers: legAttrs.length - 1,
    walkDistance: 0,
    legs: legAttrs.map((attributions, i) => ({
      mode: "rail" as const,
      startTime: "2026-05-21T08:00:00Z",
      endTime: "2026-05-21T09:00:00Z",
      from: {
        name: `From ${i}`,
        lat: 0,
        lng: 0,
        stopId: `ms:de_DELFI_${i}`,
      },
      to: {
        name: `To ${i}`,
        lat: 0,
        lng: 0,
        stopId: `ms:de_DELFI_${i + 1}`,
      },
      route: { shortName: "ICE", longName: "Express", color: "DF2027" },
      tripId: `trip-${i}`,
      geometry: {
        type: "LineString" as const,
        coordinates: [
          [0, 0],
          [0, 0],
        ] as [number, number][],
      },
      ...(attributions ? { attributions } : {}),
    })),
  };
}

describe("TransitDetailsView destination time zone", () => {
  it("renders the offset chip and the explanatory caption when the destination zone is set", () => {
    const itinerary = makeItinerary([undefined]);
    const markup = renderToStaticMarkup(
      <TransitDetailsView
        itinerary={itinerary}
        originLabel="A"
        destinationLabel="B"
        destinationTimeZone="Asia/Tokyo"
        onBack={() => {}}
      />,
    );

    // itinerary.endTime is 2026-05-21T09:00:00Z -> UTC+9 in Asia/Tokyo.
    expect(markup).toContain("UTC+9");
    expect(markup).toContain("arrivalInDestinationTime");
  });

  it("renders neither the chip nor the caption when the destination zone is null", () => {
    const itinerary = makeItinerary([undefined]);
    const markup = renderToStaticMarkup(
      <TransitDetailsView
        itinerary={itinerary}
        originLabel="A"
        destinationLabel="B"
        destinationTimeZone={null}
        onBack={() => {}}
      />,
    );

    expect(markup).not.toMatch(/\bUTC\b/);
    expect(markup).not.toContain("arrivalInDestinationTime");
  });

  it("renders neither the chip nor the caption when the zone id can't be resolved to an offset", () => {
    // A zone id the platform doesn't recognise (stale/unrecognised tzid):
    // tzOffsetLabel returns null, endTime already falls back to the viewer's
    // zone, and the caption must not claim a re-zoning that didn't happen:
    // it has to be gated on the resolved label, not the raw prop.
    const itinerary = makeItinerary([undefined]);
    const markup = renderToStaticMarkup(
      <TransitDetailsView
        itinerary={itinerary}
        originLabel="A"
        destinationLabel="B"
        destinationTimeZone="Mars/Olympus"
        onBack={() => {}}
      />,
    );

    expect(markup).not.toMatch(/\bUTC\b/);
    expect(markup).not.toContain("arrivalInDestinationTime");
  });
});

describe("TransitDetailsView fare", () => {
  it("shows the price, the reduced prices and how to pay", () => {
    const product = (amount: number, name: string, isDefault: boolean) => ({
      name: "Single",
      amount,
      currency: "USD",
      riderCategory: { name, isDefault },
      media: { name: "Transit card", type: "TRANSIT_CARD" },
    });
    const itinerary = makeItinerary([undefined]);
    nth(itinerary.legs, 0).fareTransferIndex = 0;
    itinerary.fare = {
      transfers: [{ legProducts: [[[product(3, "Adult", true), product(1, "Senior", false)]]] }],
    };
    render(
      <TransitDetailsView
        itinerary={itinerary}
        originLabel="A"
        destinationLabel="B"
        onBack={() => {}}
      />,
    );
    expect(screen.getByText("~$3.00")).toBeInTheDocument();
    expect(screen.getByText("Senior").parentElement).toHaveTextContent("Senior$1.00");
    expect(screen.queryByText("Adult")).toBeNull();
    expect(screen.getByText("Transit card")).toBeInTheDocument();
  });
});

describe("TransitDetailsView per-leg attribution", () => {
  it("keeps the nested supplier of a walk alongside the trip and the street leg", () => {
    const itinerary = makeItinerary([[ATTR_DELFI], undefined]);
    itinerary.contributors = [ATTR_DELFI];
    const walk = itinerary.legs[1];
    if (!walk) throw new Error("Missing second leg");
    walk.mode = "walking";
    walk.route = undefined;
    walk.fieldContributors = { "from.name": [ATTR_SBB] };
    render(
      <TransitDetailsView
        itinerary={itinerary}
        originLabel="A"
        destinationLabel="B"
        attributions={[]}
        onBack={() => {}}
      />,
    );
    expect(screen.getByTestId("attribution-strip-panel-header")).toHaveTextContent(
      "de_DELFI,ch_SBB",
    );
    expect(
      screen.getAllByTestId("attribution-strip-inline").map((strip) => strip.textContent),
    ).toEqual(["de_DELFI", "ch_SBB"]);
  });

  it("renders an inline AttributionStrip when the leg's attribution differs from the trip union", () => {
    const itinerary = makeItinerary([[ATTR_DELFI], [ATTR_SBB]]);
    render(
      <TransitDetailsView
        itinerary={itinerary}
        originLabel="A"
        destinationLabel="B"
        attributions={[ATTR_DELFI, ATTR_SBB]}
        onBack={() => {}}
      />,
    );
    expect(
      screen.getAllByTestId("attribution-strip-inline").map((strip) => strip.textContent),
    ).toEqual(["de_DELFI", "ch_SBB"]);
  });

  it("hides the per-leg strip when the leg's attribution equals the trip union", () => {
    const itinerary = makeItinerary([[ATTR_DELFI, ATTR_SBB]]);
    const markup = renderToStaticMarkup(
      <TransitDetailsView
        itinerary={itinerary}
        originLabel="A"
        destinationLabel="B"
        attributions={[ATTR_DELFI, ATTR_SBB]}
        onBack={() => {}}
      />,
    );
    expect(markup).not.toContain('data-testid="attribution-strip-inline"');
  });

  it("hides the per-leg strip when the leg has no attributions", () => {
    const itinerary = makeItinerary([undefined]);
    const markup = renderToStaticMarkup(
      <TransitDetailsView
        itinerary={itinerary}
        originLabel="A"
        destinationLabel="B"
        attributions={[ATTR_DELFI]}
        onBack={() => {}}
      />,
    );
    expect(markup).not.toContain('data-testid="attribution-strip-inline"');
  });
});

it("keeps selected itinerary A independent of a later mixed-page envelope", () => {
  const itinerary = { ...makeItinerary([[ATTR_DELFI]]), contributors: [ATTR_DELFI] };
  const markup = renderToStaticMarkup(
    <TransitDetailsView
      itinerary={itinerary}
      originLabel="A"
      destinationLabel="B"
      attributions={[ATTR_DELFI, ATTR_SBB]}
      onBack={() => {}}
    />,
  );
  expect(markup).toContain("de_DELFI");
  expect(markup).not.toContain("ch_SBB");
});

it.each([
  ["mo", false, "wheelchairUnconfirmed"],
  ["ms", false, "wheelchairUnconfirmed"],
  ["otp", false, "wheelchairNotSupported"],
  ["mo", true, "wheelchairSupported"],
] as const)("describes %s accessibility %s as %s", (instance, accessible, expected) => {
  const itinerary = makeItinerary([undefined]);
  itinerary.instance = instance;
  nth(itinerary.legs, 0).wheelchairAccessible = accessible;
  const markup = renderToStaticMarkup(
    <TransitDetailsView
      itinerary={itinerary}
      originLabel="A"
      destinationLabel="B"
      onBack={() => {}}
    />,
  );
  expect(markup).toContain(expected);
  if (instance !== "otp") expect(markup).not.toContain("wheelchairNotSupported");
});

it("tells which rides may refuse the bike that comes along, and nothing without one", () => {
  const itinerary = makeItinerary([undefined]);
  itinerary.instance = "mo";
  nth(itinerary.legs, 0).bikesAllowed = false;
  const markup = () =>
    renderToStaticMarkup(
      <TransitDetailsView
        itinerary={itinerary}
        originLabel="A"
        destinationLabel="B"
        onBack={() => {}}
      />,
    );
  expect(markup()).not.toContain("bikes");
  itinerary.invalidRequirements = ["bikeTransport"];
  expect(markup()).toContain("bikesUnconfirmed");
  expect(markup()).not.toContain("requirementsContradicted");
  itinerary.instance = "otp";
  expect(markup()).toContain("bikesNotSupported");
  expect(markup()).toContain("requirementsContradicted");
});

it("asks the rider to check their section when the train divides", () => {
  const itinerary = makeItinerary([undefined, undefined]);
  Object.assign(nth(itinerary.legs, 1), {
    interlineWithPrevious: true,
    intermodal: { transferType: "changeWithinVehicle" },
  });
  render(
    <TransitLegTimeline
      itinerary={itinerary}
      originLabel="A"
      destinationLabel="B"
      selectedAttributions={[]}
      live={false}
    />,
  );
  expect(screen.getByText("checkTrainSection")).toBeInTheDocument();
});

it("shows the provider's walking time when only one end of the walk has a live update", () => {
  const itinerary = makeItinerary([undefined, undefined, undefined]);
  Object.assign(nth(itinerary.legs, 1), {
    mode: "walking",
    route: undefined,
    tripId: undefined,
    startTime: "2026-05-21T08:24:00Z",
    endTime: "2026-05-21T08:25:00Z",
    durationSeconds: 300,
  });
  render(
    <TransitLegTimeline
      itinerary={itinerary}
      originLabel="A"
      destinationLabel="B"
      selectedAttributions={[]}
      live={false}
    />,
  );
  expect(screen.getByText("300s")).toBeInTheDocument();
});

it("names the platform a ride arrives at where the walk to the next one starts", () => {
  const itinerary = makeItinerary([undefined, undefined, undefined]);
  const [arriving, walk, leaving] = itinerary.legs;
  if (!arriving || !walk || !leaving) throw new Error("Missing leg");
  Object.assign(arriving.to, { platformCode: "4" });
  Object.assign(walk, { mode: "walking", route: undefined, tripId: undefined });
  Object.assign(leaving.from, { platformCode: "11" });
  render(
    <TransitDetailsView
      itinerary={itinerary}
      originLabel="A"
      destinationLabel="B"
      onBack={() => {}}
    />,
  );
  const row = (stop: string) => screen.getByText(stop).parentElement;
  expect(row("From 1")).toHaveTextContent("From 1platform 4");
  expect(row("From 2")).toHaveTextContent("From 2platform 11");
});

it("names the place where the car stays, which the planner leaves unnamed", () => {
  const itinerary = makeItinerary([undefined, undefined, undefined]);
  const [drive, walk] = itinerary.legs;
  if (!drive || !walk) throw new Error("Missing leg");
  Object.assign(drive, { mode: "driving", route: undefined });
  Object.assign(walk, { mode: "walking", route: undefined, from: { ...walk.from, name: "" } });
  render(
    <TransitDetailsView
      itinerary={itinerary}
      originLabel="A"
      destinationLabel="B"
      onBack={() => {}}
    />,
  );
  expect(screen.getByText("carPark")).toBeInTheDocument();
  cleanup();
  // Guidance leaves out the drive once it is over.
  render(
    <TransitLegTimeline
      itinerary={itinerary}
      originLabel="A"
      destinationLabel="B"
      selectedAttributions={[]}
      live={false}
      fromLegIndex={1}
    />,
  );
  expect(screen.getByText("carPark")).toBeInTheDocument();
});

it("shows the car park, the platforms, the change and the bike rule of one trip", () => {
  const itinerary = makeItinerary([undefined, undefined, undefined, undefined, undefined]);
  const [drive, toStop, first, between, second] = itinerary.legs;
  if (!drive || !toStop || !first || !between || !second) throw new Error("Missing leg");
  const street = { route: undefined, tripId: undefined };
  Object.assign(drive, { ...street, mode: "driving" });
  Object.assign(toStop, { ...street, mode: "walking", from: { ...toStop.from, name: "" } });
  Object.assign(between, { ...street, mode: "walking" });
  Object.assign(first.from, { platformCode: "2" });
  Object.assign(first.to, { platformCode: "4" });
  Object.assign(second.from, { platformCode: "11" });
  itinerary.instance = "mo";
  itinerary.invalidRequirements = ["bikeTransport"];
  first.bikesAllowed = true;
  second.bikesAllowed = false;
  render(
    <TransitDetailsView
      itinerary={itinerary}
      originLabel="A"
      destinationLabel="B"
      onBack={() => {}}
    />,
  );

  const row = (stop: string) => screen.getByText(stop).parentElement;
  expect(row("carPark")).toHaveTextContent(/^carPark$/);
  expect(row("From 2")).toHaveTextContent("From 2platform 2");
  expect(row("From 3")).toHaveTextContent("From 3platform 4");
  expect(row("From 4")).toHaveTextContent("From 4platform 11");
  // The walk between the rides has a row of its own, so the change does not repeat it.
  expect(screen.getByTestId("change")).toHaveTextContent(/^0$/);
  expect(screen.getAllByText(/bikesSupported/)).toHaveLength(1);
  expect(screen.getAllByText(/bikesUnconfirmed/)).not.toHaveLength(0);
  expect(screen.queryByText(/bikesNotSupported/)).toBeNull();
  expect(screen.queryByText(/requirementsContradicted/)).toBeNull();
});

it("opens a journey's stop as that transit stop, so its board treats it as the main stop", () => {
  render(
    <TransitDetailsView
      itinerary={makeItinerary([undefined])}
      originLabel="A"
      destinationLabel="B"
      onBack={() => {}}
    />,
  );
  fireEvent.click(screen.getByText("From 0"));
  expect(enrichment.select).toHaveBeenCalledTimes(1);
  const provisional = nth(enrichment.select.mock.calls, 0)[0] as Place;
  expect(provisional).toMatchObject({
    name: "From 0",
    rawCategory: "transit_stop",
    transitStop: { id: "ms:de_DELFI_0", name: "From 0" },
    ids: { ms: "de_DELFI_0" },
  });
});

it("names a different-service alternative and selects its complete RE1 journey with the keyboard", async () => {
  const itinerary = makeItinerary([undefined]);
  const leg = nth(itinerary.legs, 0);
  const re1 = {
    ...leg,
    mode: "rail" as const,
    route: { shortName: "RE1", longName: "" },
    tripId: "mo:re1",
  };
  const parent = {
    ...itinerary,
    legs: [
      {
        ...leg,
        alternatives: [
          {
            startTime: leg.startTime,
            endTime: leg.endTime,
            routeShortName: "RE1",
            replaces: { fromLegIndex: 0, toLegIndex: 0 },
            legs: [re1],
          },
        ],
      },
    ],
  };
  const select = vi.fn();
  render(
    <TransitDetailsView
      itinerary={parent}
      originLabel="A"
      destinationLabel="B"
      onBack={() => {}}
      onSelectItinerary={select}
    />,
  );
  const button = screen.getByRole("button", { name: /RE1/ });
  button.focus();
  await userEvent.keyboard("{Enter}");
  expect(select).toHaveBeenCalledWith(
    parent,
    expect.objectContaining({ legs: [expect.objectContaining({ tripId: "mo:re1" })] }),
  );
});

it("shows legacy compact alternatives by train name without offering an unsafe selection", () => {
  const p = makeItinerary([undefined]);
  nth(p.legs, 0).alternatives = [
    { startTime: p.startTime, endTime: p.endTime, routeShortName: "RE42" },
  ];
  render(
    <TransitDetailsView
      itinerary={p}
      originLabel="A"
      destinationLabel="B"
      onBack={() => {}}
      onSelectItinerary={vi.fn()}
    />,
  );
  expect(screen.getByText(/RE42 \d/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /RE42/ })).toBeNull();
});

it("uses the boarding and final alighting clocks for a compact through-train alternative", () => {
  const p = makeItinerary([undefined, undefined]);
  const leg = nth(p.legs, 0);
  const continuation = nth(p.legs, 1);
  leg.from = { name: "London", lat: 51.53, lng: -0.13 };
  leg.to = { name: "Ashford", lat: 51.14, lng: 0.87 };
  continuation.interlineWithPrevious = true;
  continuation.from = leg.to;
  continuation.to = { name: "Paris", lat: 48.88, lng: 2.36 };
  leg.alternatives = [{ startTime: p.startTime, endTime: p.endTime }];
  render(
    <TransitLegTimeline
      itinerary={p}
      originLabel="A"
      destinationLabel="B"
      selectedAttributions={[]}
      live={false}
    />,
  );
  expect(screen.getByText("transitAlternatives").parentElement?.textContent).toContain(
    `${p.startTime} UTC+1 – ${p.endTime} UTC+2`,
  );
});

it("uses the alternative's own ride stops instead of the trip endpoints", () => {
  const p = makeItinerary([undefined]);
  const leg = nth(p.legs, 0);
  const from = { name: "Paris", lat: 48.88, lng: 2.36 };
  const to = { name: "London", lat: 51.53, lng: -0.13 };
  leg.alternatives = [{ startTime: p.startTime, endTime: p.endTime, legs: [{ ...leg, from, to }] }];
  render(
    <TransitDetailsView
      itinerary={p}
      originLabel="A"
      destinationLabel="B"
      originTimeZone="Asia/Tokyo"
      destinationTimeZone="Asia/Tokyo"
      onBack={() => {}}
    />,
  );
  expect(screen.getByText("transitAlternatives").parentElement?.textContent).toContain(
    `${p.startTime} UTC+2 – ${p.endTime} UTC+1`,
  );
});

it("omits the line-name separator when the provider supplies only alternative times", () => {
  const p = makeItinerary([undefined]);
  nth(p.legs, 0).alternatives = [{ startTime: p.startTime, endTime: p.endTime }];
  render(
    <TransitDetailsView itinerary={p} originLabel="A" destinationLabel="B" onBack={() => {}} />,
  );
  expect(screen.getByText("transitAlternatives").parentElement?.textContent).toBe(
    `transitAlternatives${p.startTime} – ${p.endTime}`,
  );
});
