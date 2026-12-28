// @vitest-environment jsdom
import { type TransitProgress, useNavigationStore } from "@openmapx/core";
import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { render, screen } from "@/test";
import { showTransitTrip } from "@/test/trips";
import { TransitAlertBanner } from "./TransitAlertBanner";
import { TransitLegBanner } from "./TransitLegBanner";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());

const CAPTURED_MS = Date.parse("2026-10-07T08:00:00Z");

const ride = (from: Partial<TripLeg["from"]> = {}, alerts?: unknown) =>
  ({
    mode: "rail",
    tripId: "t:1",
    startTime: "2026-10-07T08:05:00Z",
    endTime: "2026-10-07T08:20:00Z",
    from: { name: "Board", stopId: "s0", lat: 0, lng: 0, ...from },
    to: { name: "Alight", stopId: "s1", lat: 0, lng: 0.004 },
    route: { shortName: "RE1", longName: "" },
    alerts,
  }) as TripLeg;

const waiting = { currentLegIndex: 0, phase: "waiting-to-board" } as TransitProgress;

afterEach(() => useNavigationStore.getState().clearTrip());

describe("TransitAlertBanner", () => {
  it("shows the alerts it can read and passes over broken ones", () => {
    const alerts = [
      null,
      { id: "a0", severity: "severe" },
      { id: "a1", severity: "unheard-of", title: "Unknown severity" },
      { id: "a2", severity: "severe", title: "Short trains" },
    ];
    const itinerary = { legs: [ride({}, alerts), ride({}, "none")] } as TripItinerary;
    render(
      <TransitAlertBanner itinerary={itinerary} currentLegIndex={0} transitProgress={waiting} />,
    );
    expect(screen.getByText("Short trains")).toBeInTheDocument();
    expect(screen.queryByText("Unknown severity")).toBeNull();
  });

  it("does not direct the rider to a new platform if the train will skip their stop", () => {
    const leg = ride({ platformCode: "7", scheduledPlatformCode: "3" });
    const itinerary = { legs: [leg] } as TripItinerary;
    showTransitTrip(itinerary, {
      transitCaptures: [
        {
          legIndex: 0,
          tripId: "t:1",
          status: "captured",
          capturedAtMs: CAPTURED_MS,
          stops: [leg.from, leg.to].map(({ name, stopId = "", lat, lng }, index) => ({
            stopId,
            name,
            lat,
            lng,
            canceled: index === 1,
          })),
        },
      ],
    });
    render(
      <TransitAlertBanner itinerary={itinerary} currentLegIndex={0} transitProgress={waiting} />,
    );
    expect(screen.queryByText("RE1: platform 7 (was 3)")).toBeNull();
  });

  it("warns about a skipped stop on a later ride, except a junction where the rider stays aboard", () => {
    const next = { ...ride(), tripId: "t:2", route: { shortName: "S2", longName: "" } };
    const itinerary = { legs: [ride(), next] } as TripItinerary;
    showTransitTrip(itinerary, {
      transitCaptures: [
        {
          legIndex: 1,
          tripId: "t:2",
          status: "captured",
          capturedAtMs: CAPTURED_MS,
          stops: [
            {
              stopId: "s0",
              name: "Board",
              lat: 0,
              lng: 0,
              canceled: true,
              fieldContributors: { canceled: [{ sourceId: "later", name: "Later calls" }] },
            },
          ],
        },
      ],
    });
    const view = (trip: TripItinerary) => (
      <TransitAlertBanner itinerary={trip} currentLegIndex={0} transitProgress={waiting} />
    );
    const { rerender } = render(view(itinerary));
    expect(screen.getByText("S2 skips Board")).toBeInTheDocument();
    const credits = () => JSON.stringify(useMapAttributionStore.getState().byLayer);
    expect(credits()).toContain("Later calls");
    rerender(view({ ...itinerary, legs: [ride(), { ...next, interlineWithPrevious: true }] }));
    expect(credits()).not.toContain("Later calls");
    expect(screen.queryByText("S2 skips Board")).toBeNull();
  });

  it("names the same platform as the ride's banner when only the itinerary was refreshed", () => {
    const leg = ride({ platformCode: "7", scheduledPlatformCode: "3" });
    const itinerary = { refreshedAt: "2026-10-07T08:01:00Z", legs: [leg] } as TripItinerary;
    const stops = [leg.from, leg.to].map(({ name, stopId = "", lat, lng }) => ({
      name,
      stopId,
      lat,
      lng,
      platform: "3",
      scheduledPlatform: "3",
    }));
    const capture = { legIndex: 0, tripId: "t:1", status: "captured" as const, stops };
    const view = () => (
      <>
        <TransitLegBanner leg={leg} legIndex={0} transitProgress={waiting} />
        <TransitAlertBanner itinerary={itinerary} currentLegIndex={0} transitProgress={waiting} />
      </>
    );
    showTransitTrip(itinerary, { transitCaptures: [{ ...capture, capturedAtMs: CAPTURED_MS }] });
    const { unmount } = render(view());
    expect(screen.getByText("RE1: platform 7 (was 3)")).toBeInTheDocument();
    expect(screen.getByText(/3 → 7/)).toBeInTheDocument();
    unmount();

    // Stops that are as new as the itinerary know better.
    showTransitTrip(itinerary, {
      transitCaptures: [{ ...capture, capturedAtMs: CAPTURED_MS + 60_000 }],
    });
    render(view());
    expect(screen.queryByText("RE1: platform 7 (was 3)")).toBeNull();
    expect(screen.queryByText(/3 → 7/)).toBeNull();
    expect(screen.getByText("Pl. 3")).toBeInTheDocument();
  });
});
