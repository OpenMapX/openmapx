import type * as maplibregl from "maplibre-gl";
import { describe, expect, it } from "vitest";
import { MAP_LAYER_SLOTS } from "@/integration-api/map/layerStack";
import type { MapLayerGroup } from "@/integration-api/map/mapLayerGroup";
import { assertGroupUsesPrefix, createMapIds, mapIdPrefix } from "./mapIds";

const SRC: maplibregl.SourceSpecification = {
  type: "geojson",
  data: { type: "FeatureCollection", features: [] },
};

describe("map ids", () => {
  it("prefixes and checks map ids", () => {
    const ids = createMapIds("acme");
    expect(ids.layer("dots")).toBe("ext:acme:dots");
    expect(() =>
      assertGroupUsesPrefix(
        {
          sources: { [ids.source("s")]: SRC },
          layers: [
            { id: "dots", slot: MAP_LAYER_SLOTS[0], type: "circle", source: ids.source("s") },
          ],
        } as never,
        ids.prefix,
      ),
    ).toThrow(/layer "dots" must start with "ext:acme:"/);
  });

  it("gives every kind the same prefix", () => {
    const ids = createMapIds("acme-quakes");
    expect(mapIdPrefix("acme-quakes")).toBe("ext:acme-quakes:");
    expect(ids.prefix).toBe("ext:acme-quakes:");
    expect(ids.source("quakes")).toBe("ext:acme-quakes:quakes");
    expect(ids.image("pin")).toBe("ext:acme-quakes:pin");
  });

  it("accepts a group whose sources, layers and images all carry the prefix", () => {
    const ids = createMapIds("acme");
    const group: MapLayerGroup = {
      sources: { [ids.source("s")]: SRC },
      layers: [
        { id: ids.layer("dots"), slot: "overlay-points", type: "circle", source: ids.source("s") },
      ],
      images: { [ids.image("pin")]: () => {} },
    };
    expect(() => assertGroupUsesPrefix(group, ids.prefix)).not.toThrow();
  });

  it("refuses an unprefixed source or image", () => {
    const ids = createMapIds("acme");
    const layers: MapLayerGroup["layers"] = [];
    expect(() => assertGroupUsesPrefix({ sources: { s: SRC }, layers }, ids.prefix)).toThrow(
      /source "s" must start with "ext:acme:"/,
    );
    expect(() =>
      assertGroupUsesPrefix(
        { sources: {}, layers, images: { "ext:other:pin": () => {} } },
        ids.prefix,
      ),
    ).toThrow(/image "ext:other:pin" must start with "ext:acme:"/);
  });
});
