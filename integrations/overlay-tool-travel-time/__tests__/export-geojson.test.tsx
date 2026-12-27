import { expect, it, vi } from "vitest";
import { downloadFile } from "@/integration-api/runtime/downloadFile";
import { nth } from "@/test";
import { exportTransitIsochrone, transitIsochroneFilename } from "../export-geojson";

vi.mock("@/integration-api/runtime/downloadFile", () => ({ downloadFile: vi.fn() }));

it("encodes the departure instant without characters that break filesystems", () => {
  const name = transitIsochroneFilename("2026-09-01T08:00:00.000Z");
  expect(name).toMatch(/^transit-isochrone-[\w-]+\.geojson$/);
  expect(name).not.toContain(":");
});

it("saves the collection with its provenance, so the file stays self-describing", async () => {
  const collection = {
    type: "FeatureCollection",
    features: [],
    openmapx: { accuracy: "sampled", method: "motis-one-to-many-grid" },
  } as unknown as GeoJSON.FeatureCollection;
  exportTransitIsochrone(collection, "x.geojson");

  const [file, filename] = nth(vi.mocked(downloadFile).mock.calls, 0);
  expect(filename).toBe("x.geojson");
  expect(file.type).toBe("application/geo+json");
  expect(JSON.parse(await file.text())).toEqual(collection);
});
