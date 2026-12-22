const PACKAGE_ID = `omp2-${"1".repeat(64)}`;
const SHA256 = "2".repeat(64);
export const SAMPLE_RECORD = {
  id: PACKAGE_ID,
  name: "Berlin",
  manifest: {
    schemaVersion: 2 as const,
    packageId: PACKAGE_ID,
    requestKey: "req-1",
    dataset: {
      id: "openmapx" as const,
      version: "2026-01",
      generatedAt: "2026-01-01T00:00:00.000Z",
      sourceMaxZoom: 14,
      tileSchema: "openmaptiles" as const,
    },
    coverage: {
      bbox: { west: 13.2, south: 52.4, east: 13.6, north: 52.6 },
      minZoom: 10,
      maxZoom: 14,
    },
    archive: {
      url: `/api/offline/packages/${PACKAGE_ID}/archive`,
      contentType: "application/vnd.pmtiles" as const,
      byteLength: 1024,
      sha256: SHA256,
      etag: `sha256-${SHA256}`,
    },
    glyphs: {
      version: "glyphs-v1",
      urlTemplate: "/api/offline/packages/glyphs/glyphs-v1/{fontstack}/{range}.pbf",
    },
    attribution: ["© OpenStreetMap contributors"],
  },
  status: "downloading" as const,
  bytesReceived: 1024,
  bytesTotal: 1024,
  verifiedPrefixBytes: 1024,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};
