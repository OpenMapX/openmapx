import type { Command } from "commander";
import { withAdminSessionOptions } from "../lib/admin-session";
import { completeCliCommand } from "../lib/control-context";
import { describeOpenUpdate, runHostUpdateCommand } from "../lib/host-release-attempt";
import { log } from "../lib/output";
import { repoPaths } from "../lib/paths";
import { runUpdateApply, runUpdateCheck } from "../lib/system-update";

/** Runs `run` with a signal that the first SIGINT or SIGTERM aborts, so the attempt ends and settles its lease. */
async function withStopSignal<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    return await run(cancel.signal);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

export function registerUpdateCommands(program: Command): void {
  const update = program
    .command("update")
    .description("Check, apply, finish and revert OpenMapX updates");

  withAdminSessionOptions(
    update
      .command("check")
      .description("Check for a release through the administrative API, as the admin panel does"),
  ).action(async (options) => {
    try {
      await runUpdateCheck({
        apiOrigin: options.apiOrigin,
        sessionFile: options.sessionFile,
        allowLoopbackHttp: options.allowLoopbackHttp,
      });
    } catch (error) {
      log.err(error instanceof Error ? error.message : "The update check is unavailable");
      process.exitCode = 1;
    }
  });

  withAdminSessionOptions(
    update
      .command("apply")
      .description("Apply an already checked immutable release through the administrative API")
      .requiredOption("--release-id <id>", "Release ID printed by update check")
      .requiredOption("--digest <sha256>", "Canonical manifest digest printed by the check"),
  )
    .requiredOption("--receipt <path>", "New private resumable receipt, in a private directory")
    .option("--no-backup", "Skip the pre-update backup, as in the admin panel")
    .option("--resume", "Resume this receipt's original request and job")
    .action(async (options) => {
      try {
        const result = await runUpdateApply({
          infraDir: repoPaths().infraDir,
          apiOrigin: options.apiOrigin,
          sessionFile: options.sessionFile,
          receipt: options.receipt,
          releaseId: options.releaseId,
          manifestDigest: options.digest,
          resume: options.resume,
          createBackup: options.backup,
          allowLoopbackHttp: options.allowLoopbackHttp,
        });
        console.log(`Coordinated update completed: ${result.jobId}`);
        console.log(
          "Verify the running container image digests and service health before declaring deployment complete.",
        );
        console.log("The session file was preserved; remove it when you no longer need it.");
      } catch (error) {
        log.err(
          error instanceof Error
            ? error.message
            : "Coordinated update unavailable; preserve the receipt and inspect Activity",
        );
        process.exitCode = 1;
      }
    });

  update
    .command("status")
    .description("Show the open update and the ways on from it, without the API")
    .action(async () => {
      let lines: string[];
      try {
        lines = await describeOpenUpdate(repoPaths().infraDir);
      } catch (error) {
        log.err(error instanceof Error ? error.message : String(error));
        completeCliCommand(1);
      }
      for (const line of lines) log.info(line);
      completeCliCommand(0);
    });

  update
    .command("finish")
    .description("Finish the open update with the new release's code, without the API")
    .action(async () => {
      const code = await withStopSignal((signal) =>
        runHostUpdateCommand({
          infraDir: repoPaths().infraDir,
          mode: "finish",
          yes: true,
          argv: process.argv.slice(2),
          signal,
        }),
      );
      completeCliCommand(code);
    });

  update
    .command("revert")
    .description(
      "Return to the release before the open update, restoring its backup, without the API",
    )
    .option("--yes", "Revert without asking")
    .action(async (options: { yes?: boolean }) => {
      const code = await withStopSignal((signal) =>
        runHostUpdateCommand({
          infraDir: repoPaths().infraDir,
          mode: "revert",
          yes: options.yes === true,
          argv: process.argv.slice(2),
          signal,
        }),
      );
      completeCliCommand(code);
    });
}
