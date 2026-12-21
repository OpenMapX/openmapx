import type { NativeNavigationProjection } from "@openmapx/core";
import { expect, it } from "vitest";
import { offlineMapCredits } from "../map";
import { offlineCredits, renderOfflineCredits } from "./offlineCredits";

const credit = (name: string) => ({ name, sourceId: name });
const labels = { modified: "changed", credits: "Credits", close: "Close" };
const packages = [
  {
    manifest: {
      attribution: ["© OpenStreetMap contributors", "OpenFreeMap", "© City <img onerror=alert()>"],
    },
  },
  { manifest: { attribution: ["OpenFreeMap", "Other terms https://source.example/"] } },
];
it("keeps literal nonstandard package notices across the installed style", () => {
  const credits = offlineMapCredits(packages);
  expect(credits.map((c) => c.name)).toEqual([
    "© OpenStreetMap contributors",
    "© OpenMapTiles",
    "OpenFreeMap",
    "© City <img onerror=alert()>",
    "Other terms https://source.example/",
  ]);
  expect(offlineCredits([], null, false, labels).visible).toEqual([]);
  const footer = document.createElement("footer");
  const view = offlineCredits(packages, null, true, labels);
  renderOfflineCredits(footer, view, labels, {});
  expect(footer.textContent).toContain("© City <img onerror=alert()>");
  expect(footer.querySelector("img, a")).toBeNull();
  expect(footer.textContent).toContain("https://www.openstreetmap.org/copyright");
  expect(footer.querySelector("button")?.textContent).toBe("Credits");
});
it("recomputes the displayed step independently of the two painted geometry suppliers", () => {
  const route = {
    geometry: [
      [0, 0],
      [1, 1],
      [2, 2],
    ],
    contributors: [credit("hidden")],
    geometryContributors: [
      { startIndex: 0, endIndex: 1, contributors: [credit("West")] },
      { startIndex: 1, endIndex: 2, contributors: [credit("East")] },
    ],
    steps: [
      { instruction: "continue", contributors: [credit("Old")] },
      { instruction: "left", contributors: [credit("Cue")] },
    ],
  };
  const view = {
    route,
    progress: { currentStepIndex: 0 },
  } as unknown as NativeNavigationProjection;
  const shown = offlineCredits([], view, true, labels);
  expect(shown.visible.join(" ")).toBe("West East Cue");
  route.steps[1] = { instruction: "left", contributors: [] };
  expect(offlineCredits([], view, true, labels).visible.join(" ")).toBe("West East");
  expect(offlineCredits([], null, true, labels).visible).toEqual([]);
  expect(offlineCredits([], view, false, labels).visible).toEqual([]);
});
it("keeps a displayed transit leg independent of map coverage and ignores hidden legs", () => {
  const view = {
    transitProgress: { position: [0, 0], currentLegIndex: 1 },
    itinerary: {
      legs: [
        { contributors: [credit("Previous")] },
        { from: { name: "A" }, to: { name: "B" }, contributors: [credit("Current")] },
      ],
    },
  } as unknown as NativeNavigationProjection;
  expect(offlineCredits([], view, false, labels).visible).toEqual(["Current"]);
  expect(offlineCredits([], { ...view, weakGps: true }, false, labels).visible).toEqual([]);
});
