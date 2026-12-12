import { loadJsonFixture } from "@openmapx/integration-framework/testing";
import { describe, expect, it } from "vitest";
import {
  type AlertOverpassElement,
  buildNavigationAlertsQuery,
  mapAlertElements,
} from "../navigation-alerts.js";

const comparison = loadJsonFixture<{
  cases: Array<{
    bounds: { south: number; west: number; north: number; east: number };
    newQuery: string;
    old: { elements: AlertOverpassElement[] };
    new: { elements: AlertOverpassElement[] };
  }>;
}>(import.meta.dirname, "../__fixtures__/neuss-alerts-old-vs-new.json");

describe("navigation alerts — old/new Overpass oracle in Neuss and Düsseldorf", () => {
  it.each(comparison.cases)("maps identical alerts at $bounds", (fixture) => {
    expect(buildNavigationAlertsQuery(fixture.bounds)).toBe(fixture.newQuery);
    const undirected = fixture.old.elements.filter((element) => {
      const tags = element.tags ?? {};
      return (
        element.type === "node" &&
        /^(stop|give_way)$/.test(tags.highway ?? "") &&
        tags.stop !== "all" &&
        !/^(forward|backward|both)$/.test(tags.direction ?? "") &&
        !/^(forward|backward|both)$/.test(tags["stop:direction"] ?? "")
      );
    });
    expect(undirected.length).toBeGreaterThan(0);
    expect(mapAlertElements(fixture.new.elements)).toEqual(mapAlertElements(fixture.old.elements));
  });
});
