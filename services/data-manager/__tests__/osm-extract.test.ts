import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { markCurrentOsmExtract } from "../src/osm-extract.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A data directory whose `osm/` holds these PBFs, each of the given size. */
function dataDir(files: Record<string, number>): string {
  const dir = mkdtempSync(join(tmpdir(), "openmapx-osm-current-"));
  dirs.push(dir);
  mkdirSync(join(dir, "osm"));
  for (const [name, size] of Object.entries(files))
    writeFileSync(join(dir, "osm", name), Buffer.alloc(size));
  return dir;
}

const record = (region: string, sizeBytes: number) => ({
  type: "osm-pbf" as const,
  id: region,
  region,
  sizeBytes,
  downloadedAt: "2026-12-01T00:00:00.000Z",
  path: `/data/osm/${region.replace("/", "-")}.osm.pbf`,
});
const germany = record("europe/germany", 49);
const france = record("europe/france", 44);
const currentIds = (listed: ReturnType<typeof markCurrentOsmExtract>) =>
  listed.filter((dataset) => dataset.current).map((dataset) => dataset.id);

describe("markCurrentOsmExtract", () => {
  it("marks the record of the one PBF on disk, not an earlier region still recorded", () => {
    // Germany was downloaded earlier and France replaced it.
    const dir = dataDir({ "europe-france.osm.pbf": 44, "europe-france.osm.pbf.openmapx.json": 10 });
    expect(currentIds(markCurrentOsmExtract(dir, [germany, france]))).toEqual(["europe/france"]);
  });

  it("marks none without exactly one PBF and one matching record", () => {
    const both = dataDir({ "europe-france.osm.pbf": 44, "europe-germany.osm.pbf": 49 });
    expect(currentIds(markCurrentOsmExtract(both, [germany, france]))).toEqual([]);
    expect(currentIds(markCurrentOsmExtract(dataDir({}), [germany]))).toEqual([]);
    const otherSize = dataDir({ "europe-germany.osm.pbf": 50 });
    expect(currentIds(markCurrentOsmExtract(otherSize, [germany]))).toEqual([]);
    expect(
      currentIds(markCurrentOsmExtract(dataDir({ "europe-germany.osm.pbf": 49 }), [france])),
    ).toEqual([]);
    expect(currentIds(markCurrentOsmExtract("/nonexistent/openmapx-data", [germany]))).toEqual([]);
  });

  it("uses only the PBF named by the active MOTIS slot, independently of osm/", () => {
    const dir = dataDir({ "europe-france.osm.pbf": 44 });
    const slot = join(dir, "motis/slots/B");
    mkdirSync(slot, { recursive: true });
    writeFileSync(
      join(dir, "motis/slot-state.json"),
      JSON.stringify({ schemaVersion: 1, activeSlot: "B" }),
    );
    writeFileSync(join(slot, "europe-germany.osm.pbf"), Buffer.alloc(49));
    const selected = () =>
      markCurrentOsmExtract(dir, [germany, france])
        .filter((d) => d.motisCurrent)
        .map((d) => d.id);
    expect(selected()).toEqual([]);
    writeFileSync(join(slot, "config.yml"), "osm: europe-germany.osm.pbf\n");
    expect(selected()).toEqual([germany.id]);
    writeFileSync(join(slot, "config.yml"), "osm: planet.osm.pbf\n");
    expect(selected()).toEqual([]);
  });

  it("leaves the records themselves as they are", () => {
    const dir = dataDir({ "europe-germany.osm.pbf": 49 });
    markCurrentOsmExtract(dir, [germany]);
    expect(germany).not.toHaveProperty("current");
  });
});
