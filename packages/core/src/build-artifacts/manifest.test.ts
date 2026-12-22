import { describe, expect, it } from "vitest";
import {
  artifactFingerprint,
  bindBuildBoundaries,
  buildRecordSchema,
  osmBuildSource,
  osrmTransferMetadata,
  parseBundleManifest,
} from "./manifest";

const manifest = {
  schemaVersion: 2,
  sourceFingerprints: [{ id: "pbf", sha256: "a".repeat(64), sizeBytes: 4 }],
  artifactFingerprint: artifactFingerprint([]),
  service: "osrm",
  builtAt: "2026-10-23T00:00:00.000Z",
  runtimeImages: { osrm: "image:1" },
  toolImages: {},
  dirs: ["osrm-graph"],
  directories: ["osrm-graph"],
  files: [],
};
describe("manifest shape and immutable content identity", () => {
  it("round-trips OSRM transfer evidence and requires the product's OSM credit", () => {
    const local = {
      schemaVersion: 2,
      service: "osrm",
      builtAt: manifest.builtAt,
      runtimeImages: manifest.runtimeImages,
      toolImages: {},
      sourceFingerprints: [{ id: "pbf", sha256: "a".repeat(64), sizeBytes: 4 }],
      artifactFingerprint: artifactFingerprint([]),
    };
    const source = osmBuildSource("2026-10-01T00:00:00.000Z");
    const metadata = {
      sources: [source],
      bbox: [-3, 40, 1, 44],
      formatVersion: "image:1",
      requiredBytes: 42,
      publisher: { instance: "3a64fe2c-0364-4a14-85f9-ab2794335d7a", release: "abc123-1-1" },
    };
    const record = { ...local, ...metadata };
    expect(
      osrmTransferMetadata(buildRecordSchema.parse(JSON.parse(JSON.stringify(record)))),
    ).toEqual(metadata);
    expect(() => osrmTransferMetadata(buildRecordSchema.parse(local))).toThrow(
      /Missing OSRM transfer metadata/,
    );
    expect(() =>
      osrmTransferMetadata(
        buildRecordSchema.parse({ ...record, sources: [{ ...source, licence: "CC0-1.0" }] }),
      ),
    ).toThrow(/source credit/);
  });
  it("rejects obsolete build records and bundles", () => {
    const { dirs, directories, files, ...record } = manifest;
    for (const patch of [{ schemaVersion: 1 }, { service: "motis" }, { sourceFingerprints: [] }]) {
      expect(buildRecordSchema.safeParse({ ...record, ...patch }).success).toBe(false);
      expect(() => parseBundleManifest(JSON.stringify({ ...manifest, ...patch }))).toThrow();
    }
  });
  it.each([
    { extra: true },
    { files: [{ path: "osrm-graph/x", sizeBytes: -1, sha256: "a".repeat(64) }] },
    { directories: ["osrm-graph", "osrm-graph"] },
    { runtimeImages: {} },
    { toolImages: [] },
  ])("rejects invalid manifest %j", (patch) =>
    expect(() => parseBundleManifest(JSON.stringify({ ...manifest, ...patch }))).toThrow(),
  );
  it("v2 hashes canonical tuples, independent of metadata and file order", () => {
    expect(artifactFingerprint([])).toBe(
      "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
    );
    expect(
      parseBundleManifest(
        JSON.stringify({
          ...manifest,
          schemaVersion: 2,

          artifactFingerprint: artifactFingerprint([]),
        }),
      ).schemaVersion,
    ).toBe(2);
  });
});

it("accepts bare v2 records and binds optional geometry to exact sources and archive", () => {
  const polygon = {
    outer: [
      [
        [1, 0],
        [4, 0],
        [4, 2],
        [1, 0],
      ],
    ] as [number, number][][],
    exclusions: [],
  };
  const coverage = bindBuildBoundaries(manifest, [polygon]);
  const bundle = { ...manifest, coverage };
  expect(parseBundleManifest(JSON.stringify(bundle)).coverage).toEqual(coverage);
  expect(parseBundleManifest(JSON.stringify(manifest)).coverage).toBeUndefined();
  const files = [{ path: "osrm-graph/x", sizeBytes: 3, sha256: "f".repeat(64) }];
  for (const change of [
    { sourceFingerprints: [{ id: "pbf", sha256: "e".repeat(64), sizeBytes: 4 }] },
    { coverage: { ...coverage, version: 2 } },
    { coverage: { ...coverage, generation: "foreign" } },
    { coverage: { ...coverage, polygons: [] } },
    { files, artifactFingerprint: artifactFingerprint(files) },
  ])
    expect(() => parseBundleManifest(JSON.stringify({ ...bundle, ...change }))).toThrow();
});
