import { readJourneyParams } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/share/SharedMapView", () => ({
  SharedMapView: () => <div data-testid="shared-map" />,
}));
vi.mock("@openmapx/integration-framework/react", () => ({
  useIntegrationRegistry: () => ({ getByDomain: () => [], getAll: () => [] }),
}));
vi.mock("@openmapx/core", async (importOriginal) => {
  const original = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...original,
    useDirections: () => ({ data: undefined, isError: false }),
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
  });

  it("renders a list share with resolved built-in name, places, and notes", () => {
    renderShare({
      type: "list",
      mode: "snapshot",
      name: "$favorites",
      icon: null,
      places: [
        { name: "Cafe", lat: 52.5, lng: 13.4, address: "Street 1", note: "good", placeId: null },
      ],
    });
    expect(screen.getByText("Favorites")).toBeInTheDocument();
    expect(screen.getByText("Cafe")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open" }).getAttribute("href")).toContain(
      "savedReference=1",
    );
    expect(screen.getByRole("link", { name: "Open" }).getAttribute("href")).toContain(
      "#sharedPlace=abcdefghijklmnopqrst",
    );
    expect(screen.getByText("good")).toBeInTheDocument();
    expect(screen.getByTestId("shared-map")).toBeInTheDocument();
  });

  it("renders a route share's waypoints and open-in-app action", () => {
    renderShare({
      type: "route",
      mode: "snapshot",
      route: {
        waypoints: [
          { lat: 52.52, lng: 13.405, label: "Berlin" },
          { lat: 53.55, lng: 9.99, label: "Hamburg" },
        ],
        mode: "driving",
      },
    });
    expect(screen.getByText("Berlin")).toBeInTheDocument();
    expect(screen.getByText("Hamburg")).toBeInTheDocument();
    const href = screen.getByRole("link", { name: "Open route in OpenMapX" }).getAttribute("href");
    expect(href?.startsWith("/")).toBe(true);
    const url = new URL(href ?? "", "https://share.example");
    expect(url.pathname).toBe("/");
    expect(url.searchParams.get("panel")).toBe("directions");
    expect(url.searchParams.getAll("waypoint")).toEqual([
      "52.52,13.405,Berlin",
      "53.55,9.99,Hamburg",
    ]);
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
    const link = screen.getByRole("link", { name: "Open route in OpenMapX" });
    const url = new URL(link.getAttribute("href") ?? "", "https://share.example");
    expect(readJourneyParams(url.searchParams)).toMatchObject({
      mode: "transit",
      timeMode: "arrive",
      tripTime: "2026-12-19T13:00:00Z",
      waypoints: [expect.anything(), { label: "Museum", place }],
      schedules: { 1: { dwellSeconds: 90 } },
    });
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
  expect(screen.getAllByText("Shared row supplier")).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: "Credits" })).toHaveLength(1);
});
