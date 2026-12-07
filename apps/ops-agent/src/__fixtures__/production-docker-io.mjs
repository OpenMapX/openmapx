#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readProductionFixtureCompose } from "./production-compose-config.ts";

// Compose runs with a reduced environment, so a test can also configure the
// fixture through `docker-fixture.json` beside the `docker` link it invokes.
const configPath = join(dirname(process.argv[1] ?? ""), "docker-fixture.json");
const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
const trace = process.env.OMX_PRODUCTION_TEST_DOCKER_TRACE ?? config.trace;
const readOnly = process.env.OMX_PRODUCTION_TEST_DOCKER_READ_ONLY === "1" || config.readOnly === true;

const args = process.argv.slice(2);
if (trace) appendFileSync(trace, JSON.stringify(args) + "\n");
if (args[0] === "compose" && args.includes("config"))
  process.stdout.write(JSON.stringify(readProductionFixtureCompose(args)));
else if (readOnly) {
  if (args[0] === "container" && args[1] === "ls") process.stdout.write("");
  else if (args[0] === "ps") process.stdout.write("");
  else if (args[0] === "compose" && args.includes("ps")) process.stdout.write("[]");
  else if (args[0] === "info") process.stdout.write("fixture-empty-host");
  else throw Error("Unexpected effect at the fixture's read-only Docker boundary");
}
