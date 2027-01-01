import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";

/** The offline repository policy checks, as root package scripts. */
export const POLICY_CHECKS = [
  "check-legal-tables",
  "check-legal-updated",
  "check-data-flows",
  "check-subject-data",
  "check-license-metadata",
  "check-air-quality-release-gates",
  "check-toolchain-pins",
  "check-feed-ids",
  "check-credential-keys",
  "check-dockerfile-sync",
  "check-image-size-dos",
  "check-docker-context-secrets",
  "check-migration-order",
  "check-drizzle-drift",
  "check-ops-authority",
  "check-declared-imports",
  "check-integration-cache-writes",
  "check-provider-http",
  "check-code-hygiene",
  "check-extension-coupling",
  "check-entur-graphql",
  "check-entur-geocoder",
  "check-conditions-administration",
  "check-mbta",
  "check-otp",
  "check-api-sdk",
  "check-data-manager-openapi",
  "check-data-manager-sdk",
  "check-api-reports",
];

/** Checks that kill a slow child process after seconds, so they run on their own. */
export const TIMED_CHECKS = ["check-image-size-dos"];

/**
 * Runs every check, even after one fails, and returns the names of the failed
 * checks in list order. The timed checks run first, one at a time; the others
 * share up to `concurrency` slots. `run` receives a script name and returns, or
 * resolves to, its exit status.
 *
 * @param {(name: string) => number | Promise<number>} run
 * @param {object} [options]
 * @param {readonly string[]} [options.checks]
 * @param {readonly string[]} [options.timed]
 * @param {number} [options.concurrency]
 * @returns {Promise<string[]>}
 */
export async function runPolicyChecks(
  run,
  { checks = POLICY_CHECKS, timed = TIMED_CHECKS, concurrency = availableParallelism() } = {},
) {
  const failed = new Set();
  const runOne = async (name) => {
    if ((await run(name)) !== 0) failed.add(name);
  };
  for (const name of checks.filter((check) => timed.includes(check))) await runOne(name);
  const waiting = checks.filter((check) => !timed.includes(check));
  const worker = async () => {
    for (let name = waiting.shift(); name !== undefined; name = waiting.shift()) await runOne(name);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, waiting.length) }, worker));
  return checks.filter((name) => failed.has(name));
}

/** Runs one root package script and prints its output in one piece when it ends. */
function runScript(name) {
  return new Promise((done) => {
    const child = spawn("pnpm", ["run", name], { stdio: ["ignore", "pipe", "pipe"] });
    const output = [];
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => output.push(chunk));
    let failure = "";
    child.once("error", (error) => {
      failure = `${name}: ${error.message}\n`;
    });
    child.once("close", (status) => {
      process.stdout.write(Buffer.concat([...output, Buffer.from(failure)]));
      done(failure ? 1 : (status ?? 1));
    });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const failed = await runPolicyChecks(runScript);
  if (failed.length > 0) {
    console.error(
      `\n${failed.length} of ${POLICY_CHECKS.length} policy checks failed:\n${failed.map((name) => `  - ${name}`).join("\n")}`,
    );
    process.exitCode = 1;
  } else {
    console.log(`\nAll ${POLICY_CHECKS.length} policy checks passed.`);
  }
}
