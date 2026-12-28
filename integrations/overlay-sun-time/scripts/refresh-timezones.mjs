#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ASSET_NAME, downloadTimezones } from "./timezone-source.mjs";

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const MAX_BYTES = 2 * 1024 * 1024;
const SIMPLIFY_PERCENT = "2%";
const COORDINATE_PRECISION = "0.001";

const work = mkdtempSync(join(tmpdir(), "omx-tz-"));

try {
  // Record the installed version because mapshaper updates can change the output.
  const mapshaperVersion = execFileSync("npx", ["--yes", "mapshaper", "--version"], {
    encoding: "utf8",
  }).trim();

  const { release, geojson } = await downloadTimezones();

  // Stage the output so validation failures leave the committed boundaries intact.
  const stagedOutputPath = join(work, "timezones.simplified.json");
  console.log(`Simplifying ${release} / ${ASSET_NAME} to ${SIMPLIFY_PERCENT}`);
  execFileSync(
    "npx",
    [
      "--yes",
      "mapshaper",
      "-i",
      "-",
      "-simplify",
      SIMPLIFY_PERCENT,
      "keep-shapes",
      "-o",
      stagedOutputPath,
      `precision=${COORDINATE_PRECISION}`,
      "format=geojson",
    ],
    { input: geojson },
  );

  const bytes = readFileSync(stagedOutputPath);
  const parsed = JSON.parse(bytes.toString("utf8"));

  // A bad simplification that silently drops a whole zone must fail here, not
  // ship. Every feature has to survive with a tzid the platform can resolve.
  for (const feature of parsed.features) {
    const tzid = feature.properties?.tzid;
    if (!tzid) throw new Error("a feature lost its tzid during simplification");
    new Intl.DateTimeFormat("en-US", { timeZone: tzid });
  }
  if (bytes.byteLength > MAX_BYTES) {
    throw new Error(`output is ${bytes.byteLength} bytes, over the ${MAX_BYTES} budget`);
  }

  const outputPath = join(DATA_DIR, "timezones.simplified.json");
  copyFileSync(stagedOutputPath, outputPath);

  writeFileSync(
    join(DATA_DIR, "timezones.meta.json"),
    `${JSON.stringify(
      {
        release,
        asset: ASSET_NAME,
        generatedAt: new Date().toISOString(),
        mapshaperVersion,
        featureCount: parsed.features.length,
        bytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
      null,
      2,
    )}\n`,
  );

  console.log(`Wrote ${parsed.features.length} zones, ${bytes.byteLength} bytes`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
