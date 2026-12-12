import { readFileSync } from "node:fs";
import { evaluatePlanetAcceptance } from "../src/jobs/transitous/planet-acceptance.js";

try {
  const path = process.argv[2];
  if (!path || process.argv.length !== 3) throw new Error("Provide one local benchmark report");
  const result = evaluatePlanetAcceptance(JSON.parse(readFileSync(path, "utf8")));
  console.log(JSON.stringify(result, null, 2));
  if (!result.meetsCriteria) process.exitCode = 1;
} catch {
  console.error(
    "Expected one readable local JSON report. Usage: tsx scripts/qualify-planet.ts <report.json>",
  );
  process.exitCode = 2;
}
