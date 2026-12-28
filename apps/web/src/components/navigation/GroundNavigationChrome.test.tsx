import { useDirectionsStore, useNavigationStore } from "@openmapx/core";
import type { Route } from "@openmapx/provider-kit/routing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { moveTrip, showGroundTrip } from "@/test/trips";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const mapCtx = { fitBounds: vi.fn() };
vi.mock("@/integration-api/map/MapContext", async () => ({
  ...(await vi.importActual<typeof import("@/integration-api/map/MapContext")>(
    "@/integration-api/map/MapContext",
  )),
  useMapOptional: () => mapCtx,
}));

// What the overview action does to the camera is the whole subject here, so the
// menu is reduced to the row that triggers it and the panel to the toggle that
// reveals the menu. Every slot and dialog around them is covered on its own.
vi.mock("./NavMenu", () => ({
  NavMenu: ({ onOverview, ...open }: Record<string, () => void>) => (
    <>
      <button type="button" onClick={onOverview}>
        overview
      </button>
      {Object.entries(open).map(([name, onOpen]) => (
        <button key={name} type="button" onClick={onOpen}>
          {name}
        </button>
      ))}
    </>
  ),
}));
vi.mock("./NavBottomBarSlot", () => ({
  NavBottomBarSlot: ({ menuToggle }: { menuToggle?: ReactNode }) => <div>{menuToggle}</div>,
}));
vi.mock("./NavManeuverSlot", () => ({ NavManeuverSlot: () => null }));
vi.mock("./NavOfflineBannerSlot", () => ({ NavOfflineBannerSlot: () => null }));
vi.mock("./NavAlertSlot", () => ({ NavAlertSlot: () => null }));
vi.mock("./NavStatusSlot", () => ({ NavStatusSlot: () => null }));
vi.mock("./NavSpeedSlot", () => ({ NavSpeedSlot: () => null }));
vi.mock("./FasterRouteBanner", () => ({ FasterRouteBanner: () => <div>faster route</div> }));
/** Stands for a dialog that can be opened and closed. */
const dialog = ({ open, onClose }: { open: boolean; onClose: () => void }) =>
  open && (
    <button type="button" onClick={onClose}>
      close
    </button>
  );
const arrivalProps = vi.hoisted(() => ({ destinationName: null as string | null }));
vi.mock("./ArrivalCard", () => ({
  ArrivalCard: ({ destinationName }: { destinationName?: string | null }) => {
    arrivalProps.destinationName = destinationName ?? null;
    return null;
  },
}));
vi.mock("./NavDirectionsDialog", () => ({ NavDirectionsDialog: dialog }));
vi.mock("./TripStopsDialog", () => ({ TripStopsDialog: dialog }));
vi.mock("./NavPerfControl", () => ({ NavPerfControl: () => null }));
vi.mock("./NavSimControl", () => ({ NavSimControl: () => null }));
vi.mock("./RouteSearchControl", () => ({ RouteSearchControl: () => null }));
vi.mock("@/components/settings/NavigationSettingsDialog", () => ({
  NavigationSettingsDialog: dialog,
}));

const { GroundNavigationChrome } = await import("./GroundNavigationChrome");
const { useRouteSearchStore } = await import("@/lib/navigation/routeSearchStore");
const { MobileRuntimeProvider } = await import("@/lib/mobile/MobileRuntimeProvider");

const route = {
  geometry: [
    [8, 50],
    [8.1, 50.1],
  ],
} as unknown as Route;

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MobileRuntimeProvider webBuildId="web-build-1" scope={{}}>
        <GroundNavigationChrome coverage={{ kind: "not-downloaded", packageIds: [] }} />
      </MobileRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("GroundNavigationChrome overview", () => {
  beforeEach(() => {
    mapCtx.fitBounds.mockClear();
    showGroundTrip(route);
  });
  afterEach(() => {
    cleanup();
    useNavigationStore.getState().clearTrip();
  });

  it("fits a date line crossing to the local stretch of road", () => {
    showGroundTrip({
      ...route,
      geometry: [
        [-179, 10],
        [179, 11],
      ],
    });
    const view = mount();
    fireEvent.click(view.getByLabelText("navigation.moreOptions"));
    fireEvent.click(view.getByText("overview"));
    expect(mapCtx.fitBounds).toHaveBeenCalledWith(
      [
        [-181, 10],
        [-179, 11],
      ],
      64,
      { bearing: 0, pitch: 0 },
    );
  });

  it("frames the whole route north-up and level", () => {
    const view = mount();
    fireEvent.click(view.getByLabelText("navigation.moreOptions"));
    fireEvent.click(view.getByText("overview"));

    // A route overview is read like a map, whatever pose the follow camera was
    // holding — and the framing only straightens and levels when it is asked to.
    expect(mapCtx.fitBounds).toHaveBeenCalledWith(
      [
        [8, 50],
        [8.1, 50.1],
      ],
      64,
      { bearing: 0, pitch: 0 },
    );
    expect(useNavigationStore.getState().cameraMode).toBe("overview");
  });
});

describe("GroundNavigationChrome faster route", () => {
  const offer = (view: ReturnType<typeof mount>) => view.queryByText("faster route");
  beforeEach(() => showGroundTrip(route));
  afterEach(() => {
    cleanup();
    useNavigationStore.getState().clearTrip();
    useRouteSearchStore.getState().reset();
  });

  // The offer takes the route by itself after a while, which nobody must miss.
  it.each(["onOpenDirections", "onOpenStops", "onOpenSettings"])(
    "is not offered underneath the dialog of %s",
    (menuRow) => {
      const view = mount();
      expect(offer(view)).toBeInTheDocument();
      fireEvent.click(view.getByLabelText("navigation.moreOptions"));
      fireEvent.click(view.getByText(menuRow));
      expect(offer(view)).toBeNull();
      fireEvent.click(view.getByText("close"));
      expect(offer(view)).toBeInTheDocument();
    },
  );

  it("is not offered underneath the search along the route", () => {
    const view = mount();
    act(() => useRouteSearchStore.getState().openPicker());
    expect(offer(view)).toBeNull();
    act(() => useRouteSearchStore.getState().closePicker());
    expect(offer(view)).toBeInTheDocument();
  });
});

describe("GroundNavigationChrome arrival metadata", () => {
  beforeEach(() => {
    arrivalProps.destinationName = null;
    showGroundTrip(route, { status: "arrived" });
  });

  afterEach(() => {
    cleanup();
    useNavigationStore.getState().clearTrip();
    useDirectionsStore.getState().close();
  });

  it("keeps the destination after the planner closes and guidance moves to parking", () => {
    showGroundTrip(route, {
      status: "arrived",
      journey: {
        version: 2,
        mode: "driving",
        waypoints: [
          { lng: 8, lat: 50 },
          { lng: 9, lat: 51, label: "Museum" },
        ],
      },
      parkingLeg: true,
    });
    useDirectionsStore.getState().close();
    mount();

    expect(arrivalProps.destinationName).toBe("Museum");
  });

  it("rejects a stale label from a different directions request", () => {
    useDirectionsStore.setState({
      waypoints: [
        { id: "a", coords: [8, 50], label: "Start", type: "origin" },
        { id: "b", coords: [9, 51], label: "Wrong place", type: "destination" },
      ],
    });

    mount();

    expect(arrivalProps.destinationName).toBeNull();
  });
});

describe("GroundNavigationChrome reroute failures", () => {
  const FAILED = "navigation.rerouteFailed";

  beforeEach(() => {
    showGroundTrip(route);
  });
  afterEach(() => {
    cleanup();
    useNavigationStore.getState().clearTrip();
  });

  it("reports each failure, but none from before the page was loaded", () => {
    moveTrip({ rerouteFailedNonce: 1_000 });
    const view = mount();
    expect(view.queryByText(FAILED)).toBeNull();

    act(() => moveTrip({ rerouteFailedNonce: 2_000 }));
    expect(view.getByText(FAILED)).toBeTruthy();
  });
});
