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
import { cleanData, linkCurrent } from "./data-operations";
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
