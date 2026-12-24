import { type LngLat, type Route, useDirectionsStore, type Waypoint } from "@openmapx/core";
import { en } from "@openmapx/i18n";
import { render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, expect, it } from "vitest";
import { RouteGapNote } from "./RouteGapNote";

const initial = useDirectionsStore.getState().waypoints;
afterEach(() => useDirectionsStore.setState({ waypoints: initial }));

function note(origin: LngLat, destination: LngLat, place?: Waypoint["place"]) {
  useDirectionsStore.setState({
    waypoints: [
      { id: "a", coords: origin, label: "A", type: "origin" },
      {
        id: "b",
        coords: destination,
        label: "B",
        type: "destination",
        place,
      },
    ],
  });
  const geometry: LngLat[] = [
    [13, 52],
    [13.5, 52],
  ];
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <RouteGapNote route={{ geometry } as Route} />
    </NextIntlClientProvider>,
  );
  return screen.queryByRole("status")?.textContent;
}

it("says how far before the destination a route ends", () => {
  expect(note([13, 52], [13.53, 52])).toBe(
    "The route ends 2.1 km from your destination (straight line). The travel time does not include that distance.",
  );
});

it("says so for the start as well", () => {
  expect(note([12.97, 52], [13.53, 52])).toMatch(
    /^The route starts 2\.1 km from your starting point \(straight line\)\. The route ends 2\.1 km/,
  );
});

it("stays quiet where the route reaches its places", () => {
  expect(note([13, 52], [13.501, 52])).toBeUndefined();
});

it("measures to the entrance a place was routed to, not to its middle", () => {
  const entrance = { placeId: "park", routingEntrance: [13.501, 52] as LngLat };
  expect(note([13, 52], [13.53, 52], entrance)).toBeUndefined();
});
