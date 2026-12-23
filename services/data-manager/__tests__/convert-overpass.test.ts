import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convertPbfToBz2ForRegion } from "../src/jobs/convert-overpass.js";
import { StateStore } from "../src/state.js";

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "openmapx-overpass-"));
  mkdirSync(join(dataDir, "bin"));
  vi.stubEnv("PATH", `${join(dataDir, "bin")}${delimiter}${process.env.PATH}`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

function command(name: string, script: string): void {
  const path = join(dataDir, "bin", name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

function convert() {
  const path = join(dataDir, "region.osm.pbf");
  writeFileSync(path, "pbf");
  const store = new StateStore(dataDir);
  store.upsert({
    type: "osm-pbf",
    id: "europe/monaco",
    region: "europe/monaco",
    sizeBytes: 3,
    downloadedAt: "2026-12-01T00:00:00.000Z",
    path,
  });
  return convertPbfToBz2ForRegion({ dataDir, store });
}

const target = () => join(dataDir, "osm-bz2", "data.osm.bz2");

describe("convertPbfToBz2ForRegion", () => {
  it("streams an extract larger than a buffered subprocess may hold", async () => {
    const bytes = 100_000_001;
    command("osmium", `head -c ${bytes} /dev/zero`);
    command("lbzip2", "cat");

    await expect(convert()).resolves.toMatchObject({ sizeBytes: bytes });
    expect(statSync(target()).size).toBe(bytes);
  });

  it("publishes nothing when a stage of the pipe fails", async () => {
    command("osmium", "printf partial; exit 1");
    command("lbzip2", "cat");

    await expect(convert()).rejects.toThrow();
    expect(existsSync(target())).toBe(false);
    expect(existsSync(`${target()}.tmp`)).toBe(false);
  });
});
