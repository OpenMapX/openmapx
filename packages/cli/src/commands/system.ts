import { existsSync } from "node:fs";
import type { Command } from "commander";
import { withAdminSessionOptions } from "../lib/admin-session";
import {
  collectOfflineReport,
  createOfflineDockerReads,
  redactionDomain,
  writeReportFile,
} from "../lib/offline-diagnostics";
import { log } from "../lib/output";
import { repoPaths, resolveInvocationPath } from "../lib/paths";
import { defaultReportPath, runOnlineDiagnostics } from "../lib/system-diagnostics";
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

  withAdminSessionOptions(
    system
      .command("diagnostics")
      .description(
        "Create the support report through the administrative API, or with --offline on this host without the API",
      )
      .option(
        "--out <file>",
        "Where to write the report (default: ./openmapx-diagnostics-<UTC>.json)",
      )
      .option("--offline", "Collect on this host without the API or the database"),
    { sessionRequired: false },
  ).action(
    async (options: {
      out?: string;
      offline?: boolean;
      sessionFile?: string;
      apiOrigin?: string;
      allowLoopbackHttp?: boolean;
    }) => {
      const out = resolveInvocationPath(options.out ?? defaultReportPath());
      try {
        if (options.offline) {
          if (options.sessionFile || options.apiOrigin || options.allowLoopbackHttp)
            throw new Error(
              "--offline reaches no API; leave out --session-file, --api-origin and --allow-loopback-http",
            );
          if (existsSync(out)) throw new Error(`${out} already exists; choose another --out`);
          const infraDir = repoPaths().infraDir;
          const report = await collectOfflineReport({
            infraDir,
            domain: redactionDomain(infraDir),
            docker: createOfflineDockerReads(),
            now: () => new Date(),
          });
          writeReportFile(out, report);
        } else {
          if (!options.sessionFile)
            throw new Error("Pass --session-file, or --offline to collect without the API");
          await runOnlineDiagnostics({
            sessionFile: options.sessionFile,
            apiOrigin: options.apiOrigin,
            allowLoopbackHttp: options.allowLoopbackHttp,
            out,
          });
        }
        log.ok(
          `Wrote ${out}. Filtered for secrets and personal data. Read it before you share it.`,
        );
      } catch (error) {
        log.err(error instanceof Error ? error.message : "The diagnostics report is unavailable");
        process.exitCode = 1;
      }
    },
  );
}
