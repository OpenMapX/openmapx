import { contributorsForField } from "@openmapx/mobility-core/contributors";
import type { LiveTransitVehicle, ServiceAlert } from "@openmapx/mobility-core/transit";
import { describe, expect, it, vi } from "vitest";
import { createQueryWrapper, fireEvent, render, screen, within } from "@/test";
import {
  prepareVehicleTransition,
  toFeature,
  toParsedVehicles,
  vehicleMapContributors,
} from "../map-layer";
import { LiveTransitPopup } from "../popup";
import type { LiveTransitSnapshot } from "../types";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
}));
const receipt = (name: string) => ({ sourceId: name, name, url: `https://example.com/${name}` });
const vehicle = {
  id: "bus",
  provider: "feed",
  sourceId: "feed",
  mode: "bus" as const,
  displayLabel: "42",
  lat: 50,
  lng: 6,
  updatedAt: "2026-10-15T18:00:00Z",
  positionKind: "observed" as const,
  speedKmh: 20,
  color: "#123456",
  contributors: [receipt("Vehicle capture")],
  alerts: ["First alert", "Second alert", "Hidden alert"].map((title) => ({
    id: title,
    title,
    severity: "warning" as const,
    providers: ["feed"],
    activePeriods: [],
    affectedRouteIds: [],
    affectedStopIds: [],
    contributors: [receipt(title)],
  })),
};

describe("live transit surface ownership", () => {
  it("reuses stationary targets during animation but still animates a bearing change", () => {
    const target = { ...vehicle, displayLabel: "43", bearing: 40 };
    expect(prepareVehicleTransition({ ...vehicle, bearing: 40 }, target)(0.5)).toBe(target);
    expect(prepareVehicleTransition({ ...vehicle, bearing: 20 }, target)(0.5).bearing).toBe(30);
  });

  it("credits the vehicle, without alerts invisible on its marker", () => {
    const contributors = JSON.parse(toFeature(vehicle).properties._mapAttributions);
    expect(contributors.map((a: { name: string }) => a.name)).toEqual(["Vehicle capture"]);
  });
  it("separates visible icon, label and on-route ring fields", () => {
    const feature = toFeature({
      ...vehicle,
      fieldContributors: {
        lat: [receipt("Position")],
        lng: [receipt("Position")],
        mode: [receipt("Mode")],
        bearing: [receipt("Bearing")],
        positionKind: [receipt("Estimate")],
        displayLabel: [receipt("Label")],
        tripId: [receipt("Trip")],
        speed: [receipt("Hidden speed")],
      },
    });
    const names = (layer: string) =>
      vehicleMapContributors({ properties: feature.properties, layer: { id: layer } }).map(
        (r) => r.name,
      );
    expect(names("live-transit-icon")).toEqual(["Position", "Mode", "Bearing", "Estimate"]);
    expect(names("live-transit-label")).toEqual(["Position", "Label"]);
    expect(names("live-transit-onroute-ring")).toEqual(["Position", "Trip"]);
  });
  it("retains old and new receipts for blended position and speed until animation completes", () => {
    const previous = {
      ...vehicle,
      lat: 40,
      lng: 2,
      speed: 2,
      bearing: 10,
      contributors: [receipt("Old capture")],
    };
    const target = { ...vehicle, speed: 4, bearing: 30, contributors: [receipt("New capture")] };
    const transition = prepareVehicleTransition(previous, target);
    const frame = transition(0.5);
    expect(frame.lat).toBe(45);
    expect(frame.lng).toBe(4);
    expect(frame.speed).toBe(3);
    expect(contributorsForField(frame, "lat").map((r) => r.name)).toEqual([
      "Old capture",
      "New capture",
    ]);
    expect(contributorsForField(frame, "speed").map((r) => r.name)).toEqual([
      "Old capture",
      "New capture",
    ]);
    expect(contributorsForField(frame, "displayLabel").map((r) => r.name)).toEqual(["New capture"]);
    expect(contributorsForField(transition(0), "lat").map((r) => r.name)).toEqual(["Old capture"]);
    expect(transition(1)).toBe(target);
    expect(
      prepareVehicleTransition(previous, { ...target, contributors: previous.contributors })(0.5)
        .fieldContributors,
    ).toBeUndefined();
  });
  it("credits mode-derived popup color but not a hidden classification notice", () => {
    render(
      <LiveTransitPopup
        vehicle={{
          ...vehicle,
          alerts: [],
          fieldContributors: {
            displayLabel: [receipt("Badge label")],
            mode: [receipt("Badge mode")],
            updatedAt: [receipt("Timestamp")],
            positionKind: [receipt("Hidden classification")],
          },
        }}
      />,
      { wrapper: createQueryWrapper() },
    );
    fireEvent.click(screen.getByRole("button", { name: "attributions" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Badge mode")).toBeVisible();
    expect(within(dialog).queryByText("Hidden classification")).toBeNull();
  });
  it("shows captured vehicle and exactly the visible alert receipts in popup details", () => {
    render(<LiveTransitPopup vehicle={vehicle} />, { wrapper: createQueryWrapper() });
    expect(screen.queryByText("Hidden alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "attributions" }));
    const dialog = screen.getByRole("dialog");
    for (const name of ["Vehicle capture", "First alert", "Second alert"])
      expect(within(dialog).getByText(name)).toBeVisible();
    expect(within(dialog).queryByText("Hidden alert")).toBeNull();
  });
});

describe("toParsedVehicles indexed alert matching", () => {
  const severityRank = (severity: ServiceAlert["severity"]) =>
    severity === "critical" ? 4 : severity === "severe" ? 3 : severity === "warning" ? 2 : 1;

  function naiveAlerts(vehicle: LiveTransitVehicle, alerts: ServiceAlert[]): ServiceAlert[] {
    return alerts
      .filter((alert) => {
        if (vehicle.routeId && alert.affectedRouteIds.includes(vehicle.routeId)) return true;
        if (vehicle.currentStopId && alert.affectedStopIds.includes(vehicle.currentStopId))
          return true;
        return false;
      })
      .sort((a, b) => severityRank(b.severity) - severityRank(a.severity));
  }

  it("deduplicates route+stop overlap, duplicate route/stop refs and preserves severity tie order", () => {
    const now = new Date().toISOString();
    const sharedAlert: ServiceAlert = {
      id: "both-severe",
      title: "Both route and stop",
      severity: "severe",
      providers: ["feed"],
      activePeriods: [],
      affectedRouteIds: ["R1", "R1"],
      affectedStopIds: ["S1", "S1"],
    };
    const alerts: ServiceAlert[] = [
      {
        id: "stop-info-1",
        title: "Stop info 1",
        severity: "info",
        providers: ["feed"],
        activePeriods: [],
        affectedRouteIds: [],
        affectedStopIds: ["S1"],
      },
      {
        id: "route-warn-1",
        title: "Route warn 1",
        severity: "warning",
        providers: ["feed"],
        activePeriods: [],
        affectedRouteIds: ["R1"],
        affectedStopIds: [],
      },
      sharedAlert,
      {
        id: "stop-warn-2",
        title: "Stop warn 2",
        severity: "warning",
        providers: ["feed"],
        activePeriods: [],
        affectedRouteIds: [],
        affectedStopIds: ["S1"],
      },
      {
        id: "route-crit",
        title: "Route critical",
        severity: "critical",
        providers: ["feed"],
        activePeriods: [],
        affectedRouteIds: ["R1"],
        affectedStopIds: [],
      },
      {
        id: "stop-severe-2",
        title: "Stop severe 2",
        severity: "severe",
        providers: ["feed"],
        activePeriods: [],
        affectedRouteIds: [],
        affectedStopIds: ["S1"],
      },
    ];
    const vehicles: LiveTransitVehicle[] = [
      {
        id: "v-both",
        provider: "feed",
        sourceId: "feed",
        mode: "bus",
        displayLabel: "1",
        lat: 50,
        lng: 6,
        routeId: "R1",
        currentStopId: "S1",
        updatedAt: now,
        positionKind: "observed",
      },
      {
        id: "v-route-only",
        provider: "feed",
        sourceId: "feed",
        mode: "bus",
        displayLabel: "2",
        lat: 50,
        lng: 6,
        routeId: "R1",
        updatedAt: now,
        positionKind: "observed",
      },
      {
        id: "v-stop-only",
        provider: "feed",
        sourceId: "feed",
        mode: "bus",
        displayLabel: "3",
        lat: 50,
        lng: 6,
        currentStopId: "S1",
        updatedAt: now,
        positionKind: "observed",
      },
      {
        id: "v-none",
        provider: "feed",
        sourceId: "feed",
        mode: "bus",
        displayLabel: "4",
        lat: 50,
        lng: 6,
        routeId: "R999",
        currentStopId: "S999",
        updatedAt: now,
        positionKind: "observed",
      },
      {
        id: "v-stale",
        provider: "feed",
        sourceId: "feed",
        mode: "bus",
        displayLabel: "5",
        lat: 50,
        lng: 6,
        routeId: "R1",
        currentStopId: "S1",
        updatedAt: "2020-01-01T00:00:00Z",
        positionKind: "observed",
      },
    ];

    const parsed = toParsedVehicles({ vehicles, alerts });
    expect(parsed.map((v) => v.id)).toEqual(["v-both", "v-route-only", "v-stop-only", "v-none"]);
    for (const v of parsed) {
      expect(v.alerts).toEqual(naiveAlerts(v, alerts));
    }
    expect(parsed[0]?.alerts.map((a) => a.id)).toEqual([
      "route-crit",
      "both-severe",
      "stop-severe-2",
      "route-warn-1",
      "stop-warn-2",
      "stop-info-1",
    ]);
    expect(toParsedVehicles(null)).toEqual([]);
  });

  it("matches naive alert filtering and sorting across randomized snapshots", () => {
    let seed = 987654321;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const severities: readonly ServiceAlert["severity"][] = [
      "info",
      "warning",
      "severe",
      "critical",
    ];
    const now = new Date().toISOString();
    const alerts: ServiceAlert[] = Array.from({ length: 80 }, (_, i) => ({
      id: `a-${i}`,
      title: `Alert ${i}`,
      severity: severities[Math.floor(rand() * severities.length)] ?? "info",
      providers: ["feed"],
      activePeriods: [],
      affectedRouteIds: Array.from(
        { length: Math.floor(rand() * 5) },
        () => `R${Math.floor(rand() * 15)}`,
      ),
      affectedStopIds: Array.from(
        { length: Math.floor(rand() * 5) },
        () => `S${Math.floor(rand() * 20)}`,
      ),
    }));
    // Include an intentionally duplicated alert reference at another index
    const firstAlert = alerts[0];
    if (firstAlert) alerts.push(firstAlert);

    const vehicles: LiveTransitVehicle[] = Array.from({ length: 150 }, (_, i) => ({
      id: `veh-${i}`,
      provider: "feed",
      sourceId: "feed",
      mode: "bus",
      displayLabel: `${i}`,
      lat: 50,
      lng: 6,
      routeId: rand() < 0.8 ? `R${Math.floor(rand() * 18)}` : undefined,
      currentStopId: rand() < 0.8 ? `S${Math.floor(rand() * 24)}` : undefined,
      updatedAt: now,
      positionKind: "observed",
    }));

    const snapshot: LiveTransitSnapshot = { vehicles, alerts };
    const parsed = toParsedVehicles(snapshot);
    expect(parsed).toHaveLength(vehicles.length);
    for (let i = 0; i < parsed.length; i++) {
      const sourceVehicle = vehicles[i];
      if (!sourceVehicle) continue;
      expect(parsed[i]?.alerts).toEqual(naiveAlerts(sourceVehicle, alerts));
    }
    // Mutating one vehicle's alerts array must not affect another vehicle sharing the same route.
    const sameRoute = parsed.filter((v) => v.routeId === "R0" && v.alerts.length > 0);
    const firstSameRoute = sameRoute[0];
    const secondSameRoute = sameRoute[1];
    if (firstSameRoute && secondSameRoute && firstAlert) {
      const beforeLen = secondSameRoute.alerts.length;
      firstSameRoute.alerts.push(firstAlert);
      expect(secondSameRoute.alerts).toHaveLength(beforeLen);
    }
  });
});
