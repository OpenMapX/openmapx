import type { RoundaboutTurn, Route } from "@openmapx/core";
import {
  formatMeasurementDistance,
  roundaboutGlyph,
  roundaboutTurnAt,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useCountryFromCoordinates: () => ({ data: "DE" }),
}));

const { NavManeuverSlot } = await import("./NavManeuverSlot");
const { useNavLaneGuidanceStore } = await import("@/lib/navigation/laneGuidanceStore");

const route = {
  distance: 1500,
  duration: 110,
  legs: [],
  mode: "driving",
  geometry: [
    [6.67, 51.17],
    [6.68, 51.18],
  ],
  steps: [
    { instruction: "Drive on", distance: 1000, duration: 60, coordinates: [] },
    {
      instruction: "Take exit 20 toward Neuss-Zentrum",
      coordinates: [],
      distance: 400,
      duration: 30,
      maneuver: { type: "turn", modifier: "right" },
      sign: {
        exitNumbers: ["20"],
        exitBranches: ["A 46"],
        exitToward: ["Neuss-Zentrum"],
      },
    },
    { instruction: "Arrive", distance: 100, duration: 20, coordinates: [] },
  ],
} as unknown as Route;

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <NavManeuverSlot />
    </QueryClientProvider>,
  );
}

describe("NavManeuverSlot", () => {
  beforeEach(() => {
    useNavigationStore.setState({
      kind: "ground",
      mode: "driving",
      route,
      progress: {
        currentStepIndex: 0,
        distanceToNextManeuver: 800,
        distanceRemaining: 1500,
        durationRemaining: 120,
        snapped: [6.67, 51.17],
        alongMeters: 0,
        deviationMeters: 0,
        segmentIndex: 0,
        etaEpochMs: 0,
        bearing: 0,
        speedMps: 30,
      },
    });
  });

  afterEach(() => {
    cleanup();
    useNavigationStore.getState().stopNavigation();
    useNavLaneGuidanceStore.getState().reset();
  });

  it("the banner shows the narrowed lanes before a close second turn", () => {
    const closeTurns = {
      ...route,
      steps: [
        { instruction: "Drive on", distance: 1000, duration: 60, coordinates: [] },
        {
          instruction: "Continue",
          distance: 120,
          duration: 10,
          coordinates: [],
          maneuver: { type: "continue" },
          lanes: [
            { indications: ["through"], valid: true },
            { indications: ["through"], valid: true },
            { indications: ["through"], valid: true },
          ],
        },
        {
          instruction: "Turn right",
          distance: 300,
          duration: 30,
          coordinates: [],
          maneuver: { type: "turn", modifier: "right" },
          lanes: [
            { indications: ["through"], valid: false },
            { indications: ["through"], valid: false },
            { indications: ["right"], valid: true, preferred: true, active: "right" },
          ],
        },
        { instruction: "Arrive", distance: 100, duration: 20, coordinates: [] },
      ],
    } as unknown as Route;
    useNavigationStore.setState({ route: closeTurns });
    const view = mount();
    const active = [...view.container.querySelectorAll("[data-valid]")].map((cell) =>
      cell.querySelector('[data-active="true"]') ? "bright" : "dim",
    );
    // All three lanes stay usable; only the right one keeps its bright arrow.
    expect(view.container.querySelectorAll('[data-valid="true"]')).toHaveLength(3);
    expect(active).toEqual(["dim", "dim", "bright"]);
  });

  it("circles a roundabout the way traffic does there, out at its exit", () => {
    // Strausberger Platz, Berlin: in from Alexanderstraße, out at the 2nd exit.
    const steps = [
      {
        instruction: "Turn right onto Alexanderstraße",
        distance: 1000,
        duration: 60,
        maneuver: { type: "turn", modifier: "right" },
        coordinates: [
          [13.427501, 52.5185],
          [13.427641, 52.518406],
        ],
      },
      {
        instruction: "Enter Strausberger Platz and take the 2nd exit",
        distance: 74,
        duration: 11,
        maneuver: { type: "roundabout" },
        roundaboutExitCount: 2,
        bearingBefore: 137,
        bearingAfter: 146,
        coordinates: [
          [13.427641, 52.518406],
          [13.427859, 52.518257],
          [13.428045, 52.518177],
          [13.428345, 52.518135],
          [13.428592, 52.518146],
        ],
      },
      {
        instruction: "Exit the roundabout",
        distance: 400,
        duration: 30,
        maneuver: { type: "exit roundabout" },
        bearingBefore: 73,
        bearingAfter: 78,
        coordinates: [
          [13.428592, 52.518146],
          [13.429106, 52.518204],
        ],
      },
    ];
    useNavigationStore.setState({ route: { ...route, steps } as unknown as Route });
    const view = mount();
    const turn = roundaboutTurnAt(steps as never, 1);
    expect(turn?.circulation).toBe("ccw");
    const drawn = [...view.container.querySelectorAll("svg path")].map((p) => p.getAttribute("d"));
    expect(drawn).toContain(roundaboutGlyph(turn as RoundaboutTurn).fills[0]);
  });

  it("counts the whole current step down to the first turn before any fix", () => {
    useNavigationStore.setState({ progress: null });
    useSettingsStore.setState({ units: "metric" });
    const view = mount();
    expect(view.container.textContent).toContain(formatMeasurementDistance(1000, "metric", "en"));
    expect(view.container.textContent).not.toContain(
      formatMeasurementDistance(400, "metric", "en"),
    );
  });

  it("passes the upcoming step's sign to the banner", () => {
    const view = mount();
    expect(view.getByTestId("exit-sign-strip")).toBeTruthy();
    expect(view.container.textContent).toContain("Neuss-Zentrum");
  });
  it("keeps OSM-only unmarked lanes blank instead of inferring an engine arrow", () => {
    useNavLaneGuidanceStore.setState({
      routeIdentity: route,
      guidanceByStep: new Map([
        [
          1,
          {
            lanes: [
              { indications: ["none"], valid: true, preferred: true },
              { indications: ["right"], valid: false },
            ],
            usableLanes: [0],
            preferredLanes: [0],
            state: "known",
            source: "osm",
          },
        ],
      ]),
    });
    const view = mount();
    expect(view.container.querySelectorAll("[data-valid] svg")).toHaveLength(1);
    expect(view.container.querySelector('[data-empty="true"]')).toHaveStyle({
      width: "12px",
      height: "2px",
    });
  });
  it("credits displayed OSM lane evidence and releases that credit on unmount", () => {
    useMapAttributionStore.setState({ byLayer: {} });
    useNavLaneGuidanceStore.setState({
      routeIdentity: route,
      guidanceByStep: new Map([
        [
          1,
          {
            lanes: [{ indications: ["through"], valid: true, preferred: true }],
            usableLanes: [0],
            preferredLanes: [0],
            state: "known",
            source: "osm",
          },
        ],
      ]),
    });
    const view = mount();
    expect(JSON.stringify(useMapAttributionStore.getState().byLayer)).toContain("OpenStreetMap");
    view.unmount();
    expect(useMapAttributionStore.getState().byLayer).toEqual({});
  });
  it("does not paint the previous route's lane choice during the reroute render", () => {
    useNavLaneGuidanceStore.setState({
      routeIdentity: route,
      guidanceByStep: new Map([
        [
          1,
          {
            source: "osm",
            lanes: [
              { indications: ["through"], valid: true, preferred: true },
              { indications: ["right"], valid: false },
            ],
            usableLanes: [0],
            preferredLanes: [0],
            state: "known",
          },
        ],
      ]),
    });
    useNavigationStore.setState({
      route: {
        ...route,
        steps: route.steps.map((step, i) =>
          i === 1
            ? {
                ...step,
                lanes: [
                  { indications: ["through"], valid: false },
                  { indications: ["right"], valid: true, preferred: true },
                ],
              }
            : step,
        ),
      },
    });
    const view = mount();
    const painted = [...view.container.querySelectorAll("[data-valid]")].map(
      (cell) =>
        !["transparent", "rgba(0, 0, 0, 0)"].includes(getComputedStyle(cell).backgroundColor),
    );
    expect(painted).toEqual([false, true]);
  });

  it("colours the sign by the country the exit stands in, not the origin's", () => {
    // Origin in Germany (blue), the border 900 m in, the exit at 1000 m in
    // Switzerland (green motorway signs).
    useNavigationStore.setState({
      routeCountries: [
        { fromMeters: 0, toMeters: 800, countryCode: "DE" },
        { fromMeters: 900, toMeters: 2000, countryCode: "CH" },
      ],
    });
    const view = mount();
    expect(view.getByTestId("exit-number-badge")).toHaveStyle({ backgroundColor: "#006b3f" });
  });

  it("falls back to the origin's colours where the route's countries are not known", () => {
    // Only a stretch past the exit is matched so far.
    useNavigationStore.setState({
      routeCountries: [{ fromMeters: 5000, toMeters: 6000, countryCode: "CH" }],
    });
    const view = mount();
    expect(view.getByTestId("exit-number-badge")).toHaveStyle({ backgroundColor: "#154889" });
  });

  it("renders no sign strip for a step without signage", () => {
    useNavigationStore.setState({
      route: {
        ...route,
        steps: [{ instruction: "Drive", distance: 1, duration: 1, coordinates: [[6.67, 51.17]] }],
      },
    });
    const view = mount();
    expect(view.queryByTestId("exit-sign-strip")).toBeNull();
  });
});
