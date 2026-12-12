import { describe, expect, it } from "vitest";
import type { WildfireFeatureCollection } from "../types";
import { isViewportWildfireFeatureCollection } from "./viewport-wildfire-validation";

const GEOMETRY: GeoJSON.Polygon = {
  type: "Polygon",
  coordinates: [
    [
      [8, 50],
      [9, 50],
      [9, 51],
      [8, 50],
    ],
  ],
};

function collection(
  source: "nifc" | "effis",
  properties: Record<string, unknown>,
): WildfireFeatureCollection {
  const id = `${source}:1`;
  return {
    type: "FeatureCollection",
    features: [{ type: "Feature", id, properties: { id, ...properties }, geometry: GEOMETRY }],
    source,
    fetchedAt: "2026-08-12T12:00:00.000Z",
    stale: false,
    truncated: false,
    sources: [String(properties.provider)],
  };
}

const NIFC_PROPERTIES = {
  kind: "reported-perimeter",
  provider: "us-nifc-fires",
  name: "Pine Fire",
};

const EFFIS_PROPERTIES = {
  kind: "satellite-burned-area",
  provider: "eu-effis-fires",
  areaHectares: 42,
};

describe("isViewportWildfireFeatureCollection sources", () => {
  it("accepts a perimeter whose provider is the source that reported it", () => {
    expect(isViewportWildfireFeatureCollection(collection("nifc", NIFC_PROPERTIES), "nifc")).toBe(
      true,
    );
  });

  it("rejects a feature without a source id and an envelope without its sources", () => {
    expect(
      isViewportWildfireFeatureCollection(
        collection("nifc", { ...NIFC_PROPERTIES, provider: "" }),
        "nifc",
      ),
    ).toBe(false);
    const { sources: _sources, ...withoutSources } = collection("effis", EFFIS_PROPERTIES);
    expect(isViewportWildfireFeatureCollection(withoutSources, "effis")).toBe(false);
  });
});

describe("isViewportWildfireFeatureCollection timestamps", () => {
  it("accepts canonical UTC millisecond timestamps for both providers", () => {
    const nifc = collection("nifc", {
      ...NIFC_PROPERTIES,
      observedAt: "2026-08-12T12:00:00.000Z",
      updatedAt: "2024-02-29T23:59:59.999Z",
      discoveredAt: "2026-08-10T01:02:03.004Z",
    });
    const effis = collection("effis", {
      ...EFFIS_PROPERTIES,
      detectedAt: "2026-08-05T00:00:00.000Z",
      updatedAt: "2026-08-12T12:00:00.000Z",
    });

    expect(isViewportWildfireFeatureCollection(nifc, "nifc")).toBe(true);
    expect(isViewportWildfireFeatureCollection(effis, "effis")).toBe(true);
  });

  it.each([
    0,
    "0",
    "2026-08-12",
    "2026-08-12T12:00:00Z",
    "2026-08-12T12:00:00.000+00:00",
    "2026-13-12T12:00:00.000Z",
    "2026-02-30T12:00:00.000Z",
    "arbitrary",
  ])("rejects non-canonical envelope fetchedAt %s", (fetchedAt) => {
    const value = { ...collection("nifc", NIFC_PROPERTIES), fetchedAt };
    expect(isViewportWildfireFeatureCollection(value, "nifc")).toBe(false);
  });

  it.each(["observedAt", "updatedAt", "discoveredAt"])("rejects invalid NIFC %s", (field) => {
    const value = collection("nifc", {
      ...NIFC_PROPERTIES,
      [field]: "2026-02-30T12:00:00.000Z",
    });
    expect(isViewportWildfireFeatureCollection(value, "nifc")).toBe(false);
  });

  it.each(["detectedAt", "updatedAt"])("rejects invalid EFFIS %s", (field) => {
    const value = collection("effis", {
      ...EFFIS_PROPERTIES,
      [field]: "2026-08-12T25:00:00.000Z",
    });
    expect(isViewportWildfireFeatureCollection(value, "effis")).toBe(false);
  });
});

it.each(["nifc", "effis"] as const)("checks closed, finite geographic rings for %s", (source) => {
  const sample = collection(source, source === "nifc" ? NIFC_PROPERTIES : EFFIS_PROPERTIES);
  const accepts = (coordinates: number[][][]) =>
    isViewportWildfireFeatureCollection(
      {
        ...sample,
        features: sample.features.map((feature) => ({
          ...feature,
          geometry: { type: "MultiPolygon", coordinates: [coordinates] },
        })),
      },
      source,
    );
  const closed = [
    [180, 89, 1],
    [-179, 89, 1],
    [-179, 90, 1],
    [180, 89, 1],
  ];
  expect(accepts([closed])).toBe(true);
  expect(accepts([])).toBe(false);
  for (const replacement of [
    [181, 89, 1],
    [-179, 91, 1],
    [-179, 90, Infinity],
  ]) {
    expect(accepts([closed.map((p, i) => (i === 1 ? replacement : p))])).toBe(false);
  }
  expect(accepts([closed.map((p, i) => (i === 3 ? [180, 89, 2] : p))])).toBe(false);
});
