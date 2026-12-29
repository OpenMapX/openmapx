import { PANEL, useDirections, useDirectionsStore, useSidebarStore } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SharedMapView } from "@/components/share/SharedMapView";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

let map: ComponentProps<typeof SharedMapView> | undefined;
vi.mock("@/components/share/SharedMapView", () => ({
  SharedMapView: (props: ComponentProps<typeof SharedMapView>) => {
    map = props;
    return <div data-testid="shared-map" />;
  },
}));
vi.mock("./SaveListCopyButton", () => ({
  SaveListCopyButton: () => <button type="button">Save a copy</button>,
}));
vi.mock("@openmapx/integration-framework/react", () => ({
  useIntegrationRegistry: () => ({ getByDomain: () => [], getAll: () => [] }),
}));
vi.mock("@openmapx/core", async (importOriginal) => {
  const original = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...original,
    useDirections: vi.fn(() => ({ data: undefined, isError: false })),
  };
});

const { SharedViewClient } = await import("./SharedViewClient");
const LEGACY_CUSTOM_LIST = "$trip";

function renderShare(share: Parameters<typeof SharedViewClient>[0]["share"]) {
  return render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Europe/Berlin">
      <SharedViewClient token="abcdefghijklmnopqrst" share={share} />
    </NextIntlClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  push.mockClear();
  useDirectionsStore.getState().close();
  useSidebarStore.getState().closeSidebar();
});

describe("SharedViewClient", () => {
  it("renders a legacy custom dollar-prefixed list name literally", () => {
    renderShare({
      type: "list",
      mode: "snapshot",
      name: LEGACY_CUSTOM_LIST,
      icon: null,
      places: [],
    });
    expect(screen.getByText("$trip")).toBeInTheDocument();
    // Nothing to save from an empty list.
    expect(screen.queryByRole("button", { name: "Save a copy" })).toBeNull();
  });

  it("renders a list share with resolved built-in name and places", () => {
    renderShare({
      type: "list",
      mode: "snapshot",
      name: "$favorites",
      icon: null,
      places: [{ name: "Cafe", lat: 52.5, lng: 13.4, address: "Street 1", placeId: null }],
    });
    expect(screen.getByText("Favorites")).toBeInTheDocument();
    expect(screen.getByText("Cafe")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open" }).getAttribute("href")).toContain(
      "savedReference=1",
    );
    expect(screen.getByRole("link", { name: "Open" }).getAttribute("href")).toContain(
      "#sharedPlace=abcdefghijklmnopqrst",
    );
    expect(screen.getByTestId("shared-map")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save a copy" })).toBeInTheDocument();
    expect(screen.queryByText("Open in OpenMapX")).toBeNull();
  });

  it("shows a chosen place on the map and marks the row of a tapped point", () => {
    renderShare({
      type: "list",
      mode: "snapshot",
      name: "Lisbon",
      icon: null,
      places: [
        { name: "Torre de Belém", lat: 38.69, lng: -9.21 },
        { name: "Castelo", lat: 38.71, lng: -9.13 },
      ],
    });
    const row = (name: string) => screen.getByRole("button", { name });
    const points = map?.points;
    expect(points).toMatchObject([{ name: "Torre de Belém" }, { name: "Castelo" }]);

    fireEvent.click(row("Castelo"));
    expect(map?.selection).toEqual({ index: 1, from: "list" });
    expect(row("Castelo")).toHaveAttribute("aria-current", "true");

    act(() => map?.onSelectPoint?.(0));
    expect(map?.selection).toEqual({ index: 0, from: "map" });
    expect(row("Torre de Belém")).toHaveAttribute("aria-current", "true");
    expect(row("Castelo")).not.toHaveAttribute("aria-current");
    // New points would move the map back to the whole list.
    expect(map?.points).toBe(points);
  });

  it("renders a route share's waypoints and open-in-app action", () => {
    renderShare({
      type: "route",
      mode: "snapshot",
      route: {
        version: 2,
        waypoints: [
          { lat: 52.52, lng: 13.405, label: "Berlin" },
          { lat: 53.55, lng: 9.99, label: "Hamburg" },
        ],
        mode: "driving",
      },
    });
    expect(screen.getByText("Berlin")).toBeInTheDocument();
    expect(screen.getByText("Hamburg")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open in OpenMapX" }));
    expect(push).toHaveBeenCalledWith("/");
    expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.DIRECTIONS);
    expect(useDirectionsStore.getState().waypoints).toMatchObject([
      { coords: [13.405, 52.52], label: "Berlin" },
      { coords: [9.99, 53.55], label: "Hamburg" },
    ]);
  });

  it("routes the preview via the shared entrance and keeps the selected pin", () => {
    const place = { placeId: "osm:way/9", routingEntrance: [13.40525, 52.52] as [number, number] };
    renderShare({
      type: "route",
      mode: "snapshot",
      route: {
        version: 2,
        mode: "walking",
        waypoints: [
          { lat: 52.519, lng: 13.405 },
          { lat: 52.52, lng: 13.405, label: "Museum", place },
        ],
      },
    });
    expect(useDirections).toHaveBeenLastCalledWith(
      expect.objectContaining({ waypoints: [[13.405, 52.519], place.routingEntrance] }),
    );
    expect(map?.points).toEqual([
      { lat: 52.519, lng: 13.405 },
      { lat: 52.52, lng: 13.405 },
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Open in OpenMapX" }));
    expect(useDirectionsStore.getState().waypoints[1]).toMatchObject({
      coords: [13.405, 52.52],
      place,
    });
  });

  it("shows nearby waypoints while directions load and opens the original coordinates", () => {
    renderShare({
      type: "route",
      mode: "snapshot",
      route: {
        version: 2,
        waypoints: [
          { lat: 10, lng: 179.75 },
          { lat: 10, lng: -179.75 },
        ],
        mode: "driving",
      },
    });
    expect(map?.points).toEqual([
      { lat: 10, lng: 179.75 },
      { lat: 10, lng: 180.25 },
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Open in OpenMapX" }));
    expect(useDirectionsStore.getState().waypoints[1]?.coords).toEqual([-179.75, 10]);
  });

  it("opens a transit share with its place, time and visit duration", () => {
    const place = { placeId: "osm:node/9", routingEntrance: [10, 53] as [number, number] };
    renderShare({
      type: "route",
      mode: "snapshot",
      route: {
        version: 2,
        mode: "transit",
        timeMode: "arrive",
        tripTime: "2026-12-19T13:00:00Z",
        waypoints: [
          { lat: 52, lng: 13 },
          { lat: 53, lng: 10, label: "Museum", place },
        ],
        schedules: [null, { dwellSeconds: 90 }],
      },
    });
    expect(useDirections).toHaveBeenLastCalledWith(expect.objectContaining({ waypoints: [] }));
    fireEvent.click(screen.getByRole("button", { name: "Open in OpenMapX" }));
    expect(useDirectionsStore.getState()).toMatchObject({
      mode: "transit",
      transitTimeMode: "arrive",
      transitArrivalTime: new Date("2026-12-19T13:00:00Z"),
      waypoints: [expect.anything(), { label: "Museum", place, schedule: { dwellSeconds: 90 } }],
    });
  });
  it("opens every appointment even when the journey exceeds the map query budget", () => {
    const waypoints = Array.from({ length: 10 }, (_, i) => ({
      lat: -45.864133,
      lng: -67.483332 + i,
      label: `Station ${i}`,
      place: { placeId: `osm:node/${i + 1}` },
    }));
    const schedules = waypoints.map((_, i) => ({
      arriveBy: `2026-12-19T1${i}:00`,
      departAfter: `2026-12-19T1${i}:30`,
      fixedAt: `2026-12-19T1${i}:15`,
      dwellSeconds: 900,
      timeZone: "America/Argentina/ComodRivadavia",
    }));
    renderShare({
      type: "route",
      mode: "snapshot",
      route: {
        version: 2,
        mode: "transit",
        waypoints,
        schedules,
        timeMode: "depart",
        tripTime: "2026-12-19T13:00:00Z",
        transit: {
          transitPreferredModes: ["train"],
          transitRoutePreference: "fewerTransfers",
          transitAccessMode: "walk",
          wheelchairRequired: true,
          maxTransfers: 2,
          transferBuffer: "relaxed",
          requireBikeTransport: false,
          deutschlandticketOnly: false,
        },
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Open in OpenMapX" }));
    expect(push).toHaveBeenCalledWith("/");
    const stops = useDirectionsStore.getState().waypoints;
    expect(stops.map((s) => s.schedule)).toEqual(schedules);
    expect(stops.map((s) => s.place)).toEqual(waypoints.map((w) => w.place));
  });
  it("renders the unavailable state for a null share", () => {
    renderShare(null);
    expect(
      screen.getByText("This link is temporarily unavailable. Please try again in a moment."),
    ).toBeInTheDocument();
  });
});

it("credits only the frozen shared row fields without a current registry fallback", () => {
  const name = {
    sourceId: "same",
    name: "Original name publisher",
    attributionText: "Original required wording",
  };
  const address = {
    sourceId: "same",
    name: "Original address publisher",
    attributionText: "Different required wording",
  };
  const geometry = { sourceId: "geometry", name: "Map coordinate publisher" };
  renderShare({
    type: "list",
    mode: "snapshot",
    name: "Trip",
    icon: null,
    places: [
      {
        name: "Cafe",
        address: "Street",
        lat: 50,
        lng: 8,
        fieldContributors: { name: [name], address: [address], lat: [geometry], lng: [] },
      },
    ],
  });
  expect(screen.getByText("Original required wording")).toBeInTheDocument();
  expect(screen.getByText("Different required wording")).toBeInTheDocument();
  expect(screen.queryByText("Map coordinate publisher")).not.toBeInTheDocument();
});

it("collects repeated frozen shared row suppliers into one data credit action", () => {
  const receipt = { sourceId: "shared", name: "Shared row supplier" };
  renderShare({
    type: "list",
    mode: "snapshot",
    name: "Trip",
    icon: null,
    places: ["One", "Two"].map((name, index) => ({
      name,
      lat: 50 + index,
      lng: 8,
      fieldContributors: { name: [receipt] },
    })),
  });
  expect(screen.getByText("Shared row supplier")).toBeVisible();
  expect(screen.getAllByRole("button", { name: "Credits" })).toHaveLength(1);
});
