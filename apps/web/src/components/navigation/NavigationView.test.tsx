// @vitest-environment jsdom

import { useNavigationStore, useSettingsStore } from "@openmapx/core";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import type { Route } from "@openmapx/provider-kit/routing";
import { act, render } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileRuntimeProvider } from "@/lib/mobile/MobileRuntimeProvider";
import { createQueryWrapper } from "@/test";
import { moveTrip, showGroundTrip, showTransitTrip } from "@/test/trips";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const requestWakeLock = vi.fn();
vi.mock("@/lib/useWakeLock", () => ({
  useWakeLock: (active: boolean) => requestWakeLock(active),
}));

// The camera loop, the saved trip and the offline maps are irrelevant to whether
// a trip asks for a wake lock, so they are left out of the tree.
vi.mock("@/lib/navigation/useNavCamera", () => ({ useNavCamera: () => {} }));
vi.mock("@/lib/navigation/useNavLaneGuidance", () => ({ useNavLaneGuidance: () => {} }));
vi.mock("@/lib/navigation/trip/useTripResume", () => ({
  useTripResume: () => ({ pending: null, accept: () => {}, discard: () => {} }),
}));
vi.mock("@/lib/navigation/useOfflineRouteCoverage", () => ({
  useOfflineRouteCoverage: () => ({ kind: "not-downloaded", packageIds: [] }),
}));

// Every child component below is likewise irrelevant to that decision.
vi.mock("./AlertWidget", () => ({ AlertWidget: () => null }));
vi.mock("./ArrivalCard", () => ({ ArrivalCard: () => null }));
vi.mock("./FasterRouteBanner", () => ({ FasterRouteBanner: () => null }));
vi.mock("./ManeuverBanner", () => ({ ManeuverBanner: () => null }));
vi.mock("./NavBottomBar", () => ({ NavBottomBar: () => null }));
vi.mock("./NavDirectionsDialog", () => ({ NavDirectionsDialog: () => null }));
vi.mock("./NavigationSessionResumeDialog", () => ({ NavigationSessionResumeDialog: () => null }));
vi.mock("./NavMenu", () => ({ NavMenu: () => null }));
vi.mock("./NavPerfControl", () => ({ NavPerfControl: () => null }));
vi.mock("./NavSimControl", () => ({ NavSimControl: () => null }));
vi.mock("./NavSwipeSheet", () => ({ NavSwipeSheet: () => null }));
vi.mock("./OfflineNavigationBanner", () => ({ OfflineNavigationBanner: () => null }));
vi.mock("./RouteSearchControl", () => ({ RouteSearchControl: () => null }));
vi.mock("./SpeedLimitBadge", () => ({ SpeedLimitBadge: () => null }));
vi.mock("@/components/settings/NavigationSettingsDialog", () => ({
  NavigationSettingsDialog: () => null,
}));

// Fetched on demand. Transforming it with the test file keeps that out of the test timeouts.
import "./GroundNavigation";
import { NavigationView } from "./NavigationView";
import { groundNavigationView } from "./navigationViews";

beforeAll(() => groundNavigationView.load().then(() => {}));

const route = {
  distance: 1000,
  duration: 200,
  geometry: [
    [0, 0],
    [0.01, 0],
  ] as [number, number][],
  legs: [],
  steps: [],
  mode: "driving" as const,
  summary: "via test",
} as unknown as Route;

// The banner slot's sign-palette country lookup is a TanStack query, so the
// tree needs the same provider the app root supplies.
const QueryWrapper = createQueryWrapper();

function renderNavigationView() {
  return render(
    <QueryWrapper>
      <MobileRuntimeProvider webBuildId="web-build-1" scope={{}}>
        <NavigationView />
      </MobileRuntimeProvider>
    </QueryWrapper>,
  );
}

/**
 * Whether a wake lock is currently being held — `false` covers both "called
 * with false" and "never called at all" (idle and transit navigation do not
 * mount the runtime that calls `useWakeLock` here).
 */
function wakeLockHeld(): boolean {
  return (requestWakeLock.mock.calls.at(-1)?.[0] as boolean | undefined) ?? false;
}

describe("NavigationView — wake lock follows live navigation status", () => {
  beforeEach(() => {
    requestWakeLock.mockClear();
    useNavigationStore.getState().clearTrip();
    useNavigationStore.setState({ keepScreenOn: true });
    useSettingsStore.setState({ units: "metric" });
  });

  afterEach(() => {
    useNavigationStore.getState().clearTrip();
  });

  it("releases the wake lock on arrival — the arrival card stays, but live sensors and rendering are done", () => {
    renderNavigationView();
    expect(wakeLockHeld()).toBe(false);
    act(() => showGroundTrip(route));
    expect(wakeLockHeld()).toBe(true);
    act(() => moveTrip({ status: "rerouting" }));
    expect(wakeLockHeld()).toBe(true);
    act(() => moveTrip({ status: "arrived" }));
    expect(wakeLockHeld()).toBe(false);
  });

  it("leaves public transport trips to their own view", () => {
    renderNavigationView();
    act(() => showTransitTrip({ legs: [] } as unknown as TripItinerary));
    expect(wakeLockHeld()).toBe(false);
  });

  it("does not request a wake lock while navigating if keepScreenOn is off", () => {
    useNavigationStore.setState({ keepScreenOn: false });
    renderNavigationView();
    act(() => showGroundTrip(route));
    expect(wakeLockHeld()).toBe(false);
  });
});
