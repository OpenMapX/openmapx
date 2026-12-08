import type { Command } from "commander";
import { withAdminSessionOptions } from "../lib/admin-session";
import { log } from "../lib/output";
import { runSystemConverge } from "../lib/system-update";

export function registerSystemCommands(program: Command): void {
  const system = program
    .command("system")
    .description("Whole-instance maintenance as the real administrator");

  withAdminSessionOptions(
    system
      .command("converge")
      .description(
        "Recreate the services that drifted from the current configuration, through the administrative API",
      ),
  ).action(async (options) => {
    try {
      await runSystemConverge({
        apiOrigin: options.apiOrigin,
        sessionFile: options.sessionFile,
        allowLoopbackHttp: options.allowLoopbackHttp,
      });
    } catch (error) {
      log.err(error instanceof Error ? error.message : "The converge is unavailable");
      process.exitCode = 1;
    }
  });
}
