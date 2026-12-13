import type { Command } from "commander";
import { completeCliCommand } from "../lib/control-context";
import { describeOpenUpdate, runHostUpdateCommand } from "../lib/host-release-attempt";
import { runHostUpdateApply } from "../lib/host-update-apply";
import { log } from "../lib/output";
import { repoPaths } from "../lib/paths";
import { runUpdateCheck } from "../lib/system-update";

/**
 * Runs `run` with a signal that the first SIGINT or SIGTERM aborts, so the
 * attempt ends and settles its lease. Every later one is handled too until
 * `run` ends: a second Ctrl-C or `docker stop` must not end this process
 * while its attempt, or the command it re-executed in another release, still
 * settles.
 */
export async function withStopSignal<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const cancel = new AbortController();
  let repeated = false;
  const stop = () => {
    if (cancel.signal.aborted && !repeated) {
      repeated = true;
      log.warn("Already stopping: the command ends once it has settled what it started.");
    }
    cancel.abort();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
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

  update
    .command("check")
    .description("Check the configured release channel for a release, without the API")
    .action(async () => {
      try {
        await runUpdateCheck({ infraDir: repoPaths().infraDir });
      } catch (error) {
        log.err(error instanceof Error ? error.message : "The update check is unavailable");
        process.exitCode = 1;
      }
    });

  update
    .command("apply")
    .description("Apply a checked release from the host, without the API")
    .requiredOption("--release-id <id>", "Release ID printed by update check")
    .requiredOption("--digest <sha256>", "Canonical manifest digest printed by update check")
    .option("--no-backup", "Skip the pre-update backup; the update then cannot be reverted")
    .action(async (options: { releaseId: string; digest: string; backup: boolean }) => {
      const code = await withStopSignal((signal) =>
        runHostUpdateApply({
          infraDir: repoPaths().infraDir,
          releaseId: options.releaseId,
          manifestDigest: options.digest,
          createBackup: options.backup !== false,
          argv: process.argv.slice(2),
          signal,
        }),
      );
      completeCliCommand(code);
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
