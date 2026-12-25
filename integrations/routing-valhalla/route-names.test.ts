import type { RouteStep } from "@openmapx/core";
import { expect, it } from "vitest";
import { viaSummaries } from "./route-names";

const route = (...streets: [name: string | undefined, distance: number][]) => ({
  steps: streets.map(
    ([name, distance]): RouteStep => ({
      instruction: "",
      distance,
      duration: 0,
      coordinates: [],
      ...(name && { roadNames: [name] }),
    }),
  ),
});

it("names a route after the street it follows furthest, not the first one", () => {
  const steps = route(
    ["Jog Lane", 5],
    ["Main Street", 900],
    [undefined, 5000],
    ["Main Street", 400],
  );
  expect(viaSummaries([steps])).toEqual(["via Main Street"]);
  expect(viaSummaries([steps], "de")).toEqual(["über Main Street"]);
  expect(viaSummaries([route([undefined, 100])])).toEqual([undefined]);
});

it("names alternatives after what sets them apart", () => {
  expect(
    viaSummaries([
      route(["Spandauer Straße", 200], ["A 111", 7800], ["Otto-Suhr-Allee", 1700]),
      route(["Spandauer Straße", 200], ["A 111", 6000], ["Beusselstraße", 3900]),
      route(["Spandauer Straße", 200], ["Friedrichstraße", 8400], ["A 111", 3100]),
    ]),
  ).toEqual(["via A 111", "via Beusselstraße", "via Friedrichstraße"]);
});

it("falls back to the longest street where alternatives share every street", () => {
  const same = route(["Jog Lane", 5], ["Main Street", 900]);
  const detour = route(["Jog Lane", 5], ["Main Street", 900], ["Side Street", 300]);
  expect(viaSummaries([same, route(["Jog Lane", 5], ["Main Street", 900])])).toEqual([
    "via Main Street",
    "via Main Street",
  ]);
  expect(viaSummaries([same, detour])).toEqual(["via Main Street", "via Side Street"]);
});
