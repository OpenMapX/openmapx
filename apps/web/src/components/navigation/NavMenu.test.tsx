import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (k: string) => k,
}));
const overlays = vi.hoisted(() => ({
  registry: [] as { id: string; serviceId?: string }[],
  unavailable: "",
}));
const trip = vi.hoisted(() => ({
  journey: null as { waypoints: unknown[] } | null,
  parkingLeg: false,
  followsTrack: false,
}));
vi.mock("@openmapx/core", () => ({
  get OVERLAY_REGISTRY() {
    return overlays.registry;
  },
  useCapabilities: () => ({ isAvailable: (id?: string) => id !== overlays.unavailable }),
  useNavigationStore: (sel: (s: unknown) => unknown) =>
    sel({ ...trip, keepScreenOn: false, toggleKeepScreenOn: () => {} }),
  useLayerStore: (sel: (s: unknown) => unknown) =>
    sel({ activeLayer: "default", setActiveLayer: () => {} }),
}));

vi.mock("./navMenuRows", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  OverlayToggleRow: ({ label }: { label: string }) => <span>{label}</span>,
}));

vi.mock("./ShareArrival", () => ({ ShareArrivalRow: () => <li>share</li> }));

import { NavMenu } from "./NavMenu";

const baseProps = {
  onOpenDirections: () => {},
  onOpenStops: () => {},
  onOverview: () => {},
  onShareArrival: () => {},
  onOpenSettings: () => {},
};

describe("NavMenu", () => {
  it("hides overlay toggles whose integration isn't registered", () => {
    const html = renderToStaticMarkup(<NavMenu {...baseProps} />);
    expect(html).not.toContain("menu.showTraffic");
    expect(html).not.toContain("menu.threeDView");
  });

  it("offers traffic only where its integration can be used", () => {
    overlays.registry = [{ id: "traffic", serviceId: "overlay-traffic-tomtom" }];
    try {
      expect(renderToStaticMarkup(<NavMenu {...baseProps} />)).toContain("menu.showTraffic");
      overlays.unavailable = "overlay-traffic-tomtom";
      expect(renderToStaticMarkup(<NavMenu {...baseProps} />)).not.toContain("menu.showTraffic");
    } finally {
      overlays.registry = [];
      overlays.unavailable = "";
    }
  });

  it("has no turns to list on a track", () => {
    expect(renderToStaticMarkup(<NavMenu {...baseProps} />)).toContain("menu.directions");
    trip.followsTrack = true;
    try {
      expect(renderToStaticMarkup(<NavMenu {...baseProps} />)).not.toContain("menu.directions");
    } finally {
      trip.followsTrack = false;
    }
  });

  it("offers the stops on a trip that has some", () => {
    try {
      trip.journey = { waypoints: ["start", "destination"] };
      expect(renderToStaticMarkup(<NavMenu {...baseProps} />)).not.toContain("menu.stops");
      trip.journey = { waypoints: ["start", "stop", "destination"] };
      expect(renderToStaticMarkup(<NavMenu {...baseProps} />)).toContain("menu.stops");
      // On the way to a car park every stop is behind.
      trip.parkingLeg = true;
      expect(renderToStaticMarkup(<NavMenu {...baseProps} />)).not.toContain("menu.stops");
    } finally {
      trip.journey = null;
      trip.parkingLeg = false;
    }
  });

  it("NavMenu shows the 3D view row under menu.threeDView", () => {
    overlays.registry = [{ id: "3d-buildings" }];
    try {
      const html = renderToStaticMarkup(<NavMenu {...baseProps} />);
      expect(html).toContain("menu.threeDView");
      expect(html).not.toContain("menu.showRaisedBuildings");
    } finally {
      overlays.registry = [];
    }
  });
});
