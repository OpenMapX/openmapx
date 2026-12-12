import type { Command } from "commander";
import { CheckFactsError, gatherCheckFacts } from "../lib/check-facts";
import {
  checkExitCode,
  collectChecks,
  printCheckReport,
  printFactsBeforeListing,
} from "../lib/check-results";
import { log, routeLogsToStderr } from "../lib/output";
import { repoPaths } from "../lib/paths";

export {
  buildProbeArgs,
  composeNetworkName,
  DEEP_PROBES,
  deploymentStateErrors,
  deploymentUserProblems,
  dockerComposeAfterDeploymentSecretCheck,
  envFilePermissionWarning,
  installedIntegrationWarnings,
  PROBE_IMAGE,
  probeFailureDetail,
} from "../lib/check-facts";

/** The exit code of `check --json` when the stack's containers cannot be listed. */
const JSON_LISTING_FAILED_EXIT_CODE = 2;

export function registerCheckCommand(program: Command): void {
  program
    .command("check")
    .description("Run health checks against running services")
    .option("--no-probe", "Skip in-network HTTP deep probes (faster; engine-health only)")
    .option("--json", "Print the checks as JSON for scripts and the operations agent")
    .action(async (options: { probe: boolean; json?: boolean }) => {
      // The document is the only line on stdout.
      if (options.json) routeLogsToStderr();
      let facts: Awaited<ReturnType<typeof gatherCheckFacts>>;
      try {
        facts = await gatherCheckFacts({ infraDir: repoPaths().infraDir, probe: options.probe });
      } catch (error) {
        if (!(error instanceof CheckFactsError)) throw error;
        printFactsBeforeListing(error.before, { problemsOnly: options.json });
        log.err(error.message);
        process.exit(options.json ? JSON_LISTING_FAILED_EXIT_CODE : error.exitCode);
      }
      const checks = collectChecks(facts);
      // With --json the problems still reach stderr, which the operations
      // agent shows as the command's log.
      printCheckReport(facts, checks, { probe: options.probe, problemsOnly: options.json });
      if (options.json) {
        process.stdout.write(`${JSON.stringify({ checks })}\n`);
        return;
      }
      const exitCode = checkExitCode(checks);
      if (exitCode !== 0) process.exit(exitCode);
    });
}
