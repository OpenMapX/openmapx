import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { acquiredIdentity, cleanData, linkCurrent, readUpdateFacts } from "./data-operations";
import { StateStore } from "./state";

let root: string, data: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "admin-data-"));
  data = join(root, "data");
  mkdirSync(data);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("keeps transit slots, previous generations and private files when cleaning all", () => {
  for (const path of [
    "motis/live",
    "motis/staging",
    ".openmapx-previous",
    "osm",
    "tileserver/tile-fonts",
  ])
    mkdirSync(join(data, path), { recursive: true });
  writeFileSync(join(data, ".erasure"), "keep");
  chmodSync(data, 0o775);
  chmodSync(join(data, "tileserver"), 0o775);
  const state = new StateStore(data);
  expect(() => cleanData(data, "../", state)).toThrow();
  expect(() => cleanData(data, "constructor", state)).toThrow();
  cleanData(data, "all", state);
  for (const path of ["motis/live", "motis/staging", ".openmapx-previous", ".erasure"])
    expect(existsSync(join(data, path))).toBe(true);
  for (const path of ["osm", "tileserver/tile-fonts"])
    expect(existsSync(join(data, path))).toBe(false);
});
it("cleans only the linked Regol input and preserves consumer data", () => {
  const graph = join(data, "valhalla/osm-pbf");
  mkdirSync(graph, { recursive: true });
  writeFileSync(join(graph, "valhalla_tiles.tar"), "last-good");
  writeFileSync(join(graph, "manual.pbf"), "unowned");
  const dir = join(data, ".inputs/regol-server/osm-pbf");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(data, "regol-server"));
  writeFileSync(join(dir, "data.osm.pbf"), "old");
  writeFileSync(join(dir, "other"), "keep");
  writeFileSync(join(data, "regol-server", "state.json"), "keep");
  cleanData(data, "osm", new StateStore(data));
  expect(existsSync(join(dir, "data.osm.pbf"))).toBe(false);
  expect(existsSync(join(dir, "other"))).toBe(true);
  expect(existsSync(join(graph, "valhalla_tiles.tar"))).toBe(true);
  expect(existsSync(join(graph, "manual.pbf"))).toBe(true);
  expect(existsSync(join(data, "regol-server", "state.json"))).toBe(true);
});
it("never traverses a symlinked consumer or dataset", () => {
  const file = join(root, "tile-fonts");
  writeFileSync(file, "keep");
  symlinkSync(root, join(data, "tileserver"));
  symlinkSync(root, join(data, "tile-fonts"));
  expect(() => cleanData(data, "fonts", new StateStore(data))).toThrow();
  expect(existsSync(file)).toBe(true);
});
it("refuses a stale revision and leaves datasets alone if metadata is unreadable", () => {
  mkdirSync(join(data, "osm"));
  writeFileSync(join(data, ".data-manager-state.json"), "{");
  expect(() => cleanData(data, "osm", new StateStore(data))).toThrow(/unreadable/);
  expect(existsSync(join(data, "osm"))).toBe(true);
  expect(() => linkCurrent(data, "stale", root)).toThrow(/generation conflict/);
});

it("only publishes selected sources, never pruning unrelated graphs or missing inputs", () => {
  const dir = join(root, "state/data-manager/applied");
  mkdirSync(dir, { recursive: true });
  const revisionId = "cfg1_" + "a".repeat(43);
  const entry = {
    source: "data/osm",
    target: "data/.inputs/regol-server/osm-pbf",
    dataType: "osm-pbf",
    consumerService: "regol-server",
    targetFilename: "data.osm.pbf",
  };
  const unrelated = {
    source: "data/osrm",
    target: "data/osrm/osrm-graph",
    dataType: "osrm-graph",
    consumerService: "osrm",
  };
  writeFileSync(
    join(dir, "plan.json"),
    JSON.stringify({ revisionId, region: null, plan: [entry, unrelated] }),
  );
  mkdirSync(join(data, "osm"));
  writeFileSync(join(data, "osm/de.osm.pbf"), "old");
  const old = acquiredIdentity(data, "osm");
  expect(linkCurrent(data, revisionId, root, ["osm"], { osm: old })).toMatchObject({
    linked: 1,
    entries: 1,
  });
  rmSync(join(data, "osm/de.osm.pbf"));
  writeFileSync(join(data, "osm/de.osm.pbf"), "changed");
  expect(() => linkCurrent(data, revisionId, root, ["osm"], { osm: old })).toThrow(/changed/);
  rmSync(join(data, "osm"), { recursive: true });
  expect(() => linkCurrent(data, revisionId, root, ["osm"])).toThrow();
  expect(existsSync(join(data, ".inputs/regol-server/osm-pbf/data.osm.pbf"))).toBe(true);
});

it("projects only the applied update facts, never deployment details or environment fallbacks", () => {
  const dir = join(root, "state/data-manager/applied");
  mkdirSync(dir, { recursive: true });
  expect(readUpdateFacts(root)).toBeNull();
  const revisionId = "cfg1_" + "a".repeat(43);
  const facts = { version: 1, enabled: ["osrm"], countries: [], region: null, basemap: "build" };
  const publish = (fields: object) =>
    writeFileSync(
      join(dir, "plan.json"),
      JSON.stringify({ revisionId, region: null, plan: [], ...fields }),
    );
  publish({});
  expect(readUpdateFacts(root)).toBeNull();
  publish({ facts, unrelated: "hidden" });
  expect(readUpdateFacts(root)).toEqual({ revisionId, facts });
  publish({ facts: { ...facts, secret: "hidden" } });
  expect(() => readUpdateFacts(root)).toThrow();
});
