import type { ChainedTripPlan } from "@openmapx/core";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { describe, expect, it, vi } from "vitest";
import { nth, render, screen, userEvent } from "@/test";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

vi.mock("@/components/panels/directions/TransitRouteView", () => ({
  TransitItineraryCard: ({
    itinerary,
    onDetails,
  }: {
    itinerary: { duration: number };
    onDetails: () => void;
  }) => (
    <div data-testid="itinerary-card">
      {itinerary.duration}
      <button type="button" onClick={onDetails}>
        Details
      </button>
    </div>
  ),
}));

vi.mock("@/components/ui/AttributionStrip", () => ({
  AttributionStrip: ({ attributions }: { attributions: { sourceId: string }[] }) => (
    <div data-testid="credits">{attributions.map((x) => x.sourceId).join(",")}</div>
  ),
}));

import { TransitChainView } from "./TransitChainView";

const plan = {
  segments: [
    {
      fromIndex: 0,
      toIndex: 1,
      itinerary: {
        duration: 2400,
        startTime: "2026-09-01T09:10:00Z",
        endTime: "2026-09-01T09:50:00Z",
        transfers: 0,
        walkDistance: 0,
        legs: [],
      },
      alternatives: [],
      boardingWaitSeconds: 600,
      delaySeconds: 0,
    },
    {
      fromIndex: 1,
      toIndex: 2,
      itinerary: {
        duration: 1800,
        startTime: "2026-09-01T10:20:00Z",
        endTime: "2026-09-01T10:50:00Z",
        transfers: 1,
        walkDistance: 0,
        legs: [],
      },
      alternatives: [],
      boardingWaitSeconds: 0,
      delaySeconds: 360,
    },
  ],
  schedule: {
    stops: [],
    legs: [],
    departure: "2026-09-01T09:00:00+00:00",
    arrival: "2026-09-01T10:50:00+00:00",
    totalTravelSeconds: 4200,
    totalDwellSeconds: 1800,
    totalWaitSeconds: 600,
    multiDay: false,
    violations: [],
  },
  fidelity: "exact",
  warnings: [],
} as unknown as ChainedTripPlan;

const labels = ["Home", "Dentist", "Airport"];

describe("TransitChainView", () => {
  it("places each itinerary, wait and delay under the stops its segment connects", () => {
    render(<TransitChainView plan={plan} waypointLabels={labels} />);
    const cards = screen.getAllByTestId("itinerary-card");
    expect(cards).toHaveLength(2);
    expect(nth(cards, 0)).toHaveTextContent("2400");
    expect(nth(cards, 1)).toHaveTextContent("1800");
    const first = screen.getByText(/Home – Dentist/);
    const second = screen.getByText(/Dentist – Airport/);
    const wait = screen.getByText(/directions\.chainBoardingWait/);
    const delay = screen.getByText(/directions\.chainDelay/);
    const expectPrecedes = (a: Node, b: Node) =>
      expect(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expectPrecedes(first, wait);
    expectPrecedes(wait, nth(cards, 0));
    expectPrecedes(nth(cards, 0), second);
    expectPrecedes(second, delay);
    expectPrecedes(delay, nth(cards, 1));
  });
});

describe("backward partial transit chains", () => {
  it("places warnings at original segment indices and retains the failed prefix warning once", async () => {
    const onDetails = vi.fn();
    render(
      <TransitChainView
        plan={{
          ...plan,
          segments: plan.segments.map((segment, index) => ({
            ...segment,
            fromIndex: index + 1,
            toIndex: index + 2,
          })),
          warnings: [
            { kind: "missed-connection", afterSegmentIndex: 1, overlapSeconds: 300 },
            { kind: "cancelled-leg", segmentIndex: 2 },
            { kind: "no-connection", segmentIndex: 0 },
          ],
        }}
        waypointLabels={[...labels, "Hotel"]}
        onSegmentDetails={onDetails}
      />,
    );
    const cards = screen.getAllByTestId("itinerary-card");
    const missed = screen.getByText("directions.chainMissedConnection");
    const cancelled = screen.getByText("directions.chainCancelledLeg");
    const failed = screen.getByText("directions.chainNoConnection");
    expect(screen.getAllByRole("alert")).toHaveLength(3);
    expect(
      nth(cards, 0).compareDocumentPosition(missed) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      missed.compareDocumentPosition(nth(cards, 1)) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      nth(cards, 1).compareDocumentPosition(cancelled) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      cancelled.compareDocumentPosition(failed) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await userEvent.click(nth(screen.getAllByRole("button", { name: "Details" }), 0));
    expect(onDetails).toHaveBeenCalledWith(0);
  });

  it("shows the actual late arrival and the existing deadline alert", () => {
    render(
      <TransitChainView
        plan={{
          ...plan,
          schedule: {
            ...plan.schedule,
            departure: "2026-09-01T09:30:00+00:00",
            arrival: "2026-09-01T10:30:00+00:00",
            violations: [
              {
                kind: "late-arrival",
                waypointIndex: 1,
                requiredBy: "2026-09-01T10:00:00+00:00",
                earliestArrival: "2026-09-01T10:30:00+00:00",
                shortfallSeconds: 1800,
              },
            ],
          },
        }}
        waypointLabels={labels}
      />,
    );
    expect(screen.getByText(/09:30 AM – 10:30 AM/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("directions.scheduleLateArrival");
  });
});

it("credits selected chain segments and derived schedule without unused alternatives", () => {
  const a = {
    sourceId: "feed-a",
    name: "A",
    url: "https://a.test",
    licensing: licensingFromDeclaration("CC0", undefined, "A"),
  };
  const b = {
    sourceId: "feed-b",
    name: "B",
    url: "https://b.test",
    licensing: licensingFromDeclaration("CC0", undefined, "B"),
  };
  render(
    <TransitChainView
      plan={{
        ...plan,
        contributors: [a, b],
        segments: [
          {
            ...nth(plan.segments, 0),
            contributors: [a],
            itinerary: { ...nth(plan.segments, 0).itinerary, contributors: [a] },
            alternatives: [{ ...nth(plan.segments, 0).itinerary, contributors: [b] }],
            fieldContributors: { boardingWaitSeconds: [a], delaySeconds: [] },
          },
        ],
        fieldContributors: { schedule: [a] },
      }}
      waypointLabels={labels}
    />,
  );
  expect(screen.getAllByTestId("credits").map((node) => node.textContent)).toEqual([
    "feed-a",
    "feed-a",
  ]);
});
