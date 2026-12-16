import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  decodeGbfsCatalogLock,
  decodeTransitousLock,
  MOBILITYDATA_GBFS_CATALOG_COMMIT,
} from "../src/index.js";
import { releaseGbfsCatalogPin, releaseTransitousPin } from "../src/pins.js";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const tracked = (name: string) =>
  JSON.parse(readFileSync(join(ROOT, "infra", "docker", name), "utf8")) as unknown;

describe("the release's catalog pins", () => {
  it("are the repository's tracked pins, run from source", () => {
    expect(releaseTransitousPin()).toEqual(decodeTransitousLock(tracked("transitous.lock.json")));
    expect(releaseGbfsCatalogPin()).toEqual(
      decodeGbfsCatalogLock(tracked("gbfs-catalog.lock.json")),
    );
    expect(releaseGbfsCatalogPin().commit).toBe(MOBILITYDATA_GBFS_CATALOG_COMMIT);
  });
});
