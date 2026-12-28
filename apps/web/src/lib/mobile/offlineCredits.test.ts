import { expect, it } from "vitest";
import { offlineMapCredits } from "../map";
import {
  fittingOfflinePackages,
  type OfflineTrip,
  offlineCredits,
  renderOfflineCredits,
  supportsPackageCredits,
} from "./offlineCredits";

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
it("rejects empty or oversized packages before replacing existing map credits", () => {
  expect(supportsPackageCredits([])).toBe(false);
  expect(supportsPackageCredits([" "])).toBe(false);
  expect(supportsPackageCredits(["x".repeat(2049)])).toBe(false);
  expect(supportsPackageCredits(Array(65).fill("Credit"))).toBe(false);
  expect(supportsPackageCredits(["© City"])).toBe(true);
});
it("keeps the previous usable package combination if added notices wrap beyond the viewport budget", () => {
  const area = (id: string, text: string, createdAt: number) => ({
    id,
    createdAt,
    manifest: { attribution: [text] },
  });
  const first = area("first", "Existing", 1);
  const same = area("second", "Existing", 2);
  const large = area("large", "Large notice".repeat(90), 3);
  const result = fittingOfflinePackages(
    [large, same, first],
    (candidate) => offlineCredits(candidate, null, false, labels).visible.join(" ").length < 300,
  );
  expect(result.map((item) => item.id)).toEqual(["first", "second"]);
});
it("credits the next instruction, but derives the distance from the active endpoint", () => {
  const route = {
    distance: 240,
    geometry: [
      [0, 0],
      [1, 1],
      [2, 2],
    ],
    fieldContributors: { geometry: [credit("Geometry")], distance: [credit("Total")] },
    steps: [
      { distance: 100, fieldContributors: { distance: [credit("Current distance")] } },
      {
        distance: 140,
        instruction: "turn",
        fieldContributors: {
          distance: [credit("Next distance")],
          instruction: [credit("Directions")],
          coordinates: [credit("Endpoint")],
        },
      },
    ],
  };
  const view = {
    route,
    progress: { currentStepIndex: 0, distanceToNextManeuver: 50 },
  } as unknown as OfflineTrip;
  expect(offlineCredits([], view, false, labels).visible).toEqual([
    "Directions",
    "Current distance",
  ]);
  const projected = {
    ...view,
    route: {
      ...route,
      steps: route.steps.map((step, i) => ({
        ...step,
        coordinates: [
          [i, i],
          [i + 1, i + 1],
        ],
      })),
    },
  } as unknown as OfflineTrip;
  const visible = offlineCredits([], projected, false, labels).visible;
  expect(visible).toContain("Directions");
  expect(visible).toContain("Geometry");
  expect(visible).toContain("Endpoint");
  expect(visible.join(" ")).not.toContain("distance");
});
it("refuses an offline credit with missing required branding before accepting the layer", () => {
  const view = {
    route: {
      geometry: [
        [0, 0],
        [1, 1],
      ],
      contributors: [
        {
          sourceId: "brand",
          name: "Brand",
          licensing: {
            version: 1,
            bindings: [
              {
                scope: "data",
                subject: "Data",
                license: { kind: "unknown" },
                attribution: {
                  placement: "visible",
                  surfaces: ["map"],
                  basis: "provider-terms",
                  reviewedAt: "2026-12-21",
                  evidenceUrls: ["https://example.com/"],
                  reason: "Required logo",
                  logo: "maptiler",
                },
              },
            ],
          },
        },
      ],
    },
  } as unknown as OfflineTrip;
  const projection = offlineCredits([], view, true, labels);
  const footer = document.createElement("footer");
  expect(renderOfflineCredits(footer, projection, labels, {})).toBe(false);
  expect(footer.querySelector("img")).toBeNull();
  const src = "data:image/svg+xml,logo";
  expect(
    renderOfflineCredits(footer, projection, labels, { "/attribution/maptiler.svg": src }),
  ).toBe(true);
  expect(footer.querySelector("img")?.src).toBe(src);
});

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
  renderOfflineCredits(footer, offlineCredits([], null, false, labels), labels, {});
  expect(footer.hidden).toBe(true);
  expect(footer.childElementCount).toBe(0);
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
  } as unknown as OfflineTrip;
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
  } as unknown as OfflineTrip;
  expect(offlineCredits([], view, false, labels).visible).toEqual(["Current"]);
  expect(offlineCredits([], { ...view, weakGps: true }, false, labels).visible).toEqual([]);
  const estimated = { ...view, weakGps: true, coasting: true };
  expect(offlineCredits([], estimated, false, labels).visible).toEqual(["Current"]);
  const leg = view.itinerary?.legs[1];
  if (!leg) throw new Error("Missing current leg");
  Object.assign(leg.from, { contributors: [] });
  Object.assign(leg.to, { contributors: [credit("Destination")] });
  expect(offlineCredits([], view, false, labels).visible).toEqual(["Destination"]);
});

it("shortens only reviewed offline notices and keeps full licence destinations in the local dialog", () => {
  const attribution = [
    "© OpenStreetMap contributors",
    "© OpenMapTiles",
    "OpenFreeMap",
    "© OpenMapTiles with changes https://local.example/",
  ];
  const result = offlineCredits([{ manifest: { attribution } }], null, false, labels);
  expect(result.visible).toEqual(["© OpenStreetMap (ODbL)", "© OpenMapTiles.org", attribution[3]]);
  const details = result.details.join(" ");
  for (const url of [
    "https://www.openstreetmap.org/copyright",
    "https://openmaptiles.org/",
    "https://openfreemap.org/",
  ])
    expect(details).toContain(url);
});
