import { randomBytes } from "node:crypto";
import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Command } from "commander";
import { isDigestImage } from "../lib/launcher-reexec";
import { LAUNCHER_SCRIPT } from "../lib/launcher-script";
import { log } from "../lib/output";

const BOOTSTRAP_LINE = "\nBOOTSTRAP_IMAGE=''\n";

/** The launcher script with `image` as the image it runs before any configuration generation exists. */
export function launcherScriptFor(image: string): string {
  if (!isDigestImage(image))
    throw new Error(`The launcher's image must be named by its digest: ${image}`);
  const at = LAUNCHER_SCRIPT.indexOf(BOOTSTRAP_LINE);
  if (at < 0 || LAUNCHER_SCRIPT.indexOf(BOOTSTRAP_LINE, at + 1) >= 0)
    throw new Error("The bundled launcher script has no single bootstrap image line.");
  return `${LAUNCHER_SCRIPT.slice(0, at)}\nBOOTSTRAP_IMAGE='${image}'\n${LAUNCHER_SCRIPT.slice(at + BOOTSTRAP_LINE.length)}`;
}

/** `--image`, else the image the launcher runs this CLI from. */
function chosenImage(option: string | undefined): string {
  const image = option || process.env.OPENMAPX_LAUNCHER_IMAGE || "";
  if (!image)
    throw new Error(
      "Name the launcher's image with --image <reference@sha256:…>, or run this command through the openmapx launcher.",
    );
  return image;
}

/** Writes `contents` beside `path`, executable, and renames it over `path`. */
function replaceAtomically(path: string, contents: string): void {
  const target = resolve(path);
  const temporary = join(
    dirname(target),
    `.${basename(target)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(temporary, contents, { mode: 0o755, flag: "wx" });
    chmodSync(temporary, 0o755);
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function registerLauncherCommands(program: Command): void {
  const launcher = program
    .command("launcher")
    .description("Print or install the host's openmapx launcher of this release");

  launcher
    .command("print")
    .description("Write the launcher script to stdout")
    .option("--image <reference>", "The image it runs before any configuration exists, by digest")
    .action((options: { image?: string }) => {
      try {
        process.stdout.write(launcherScriptFor(chosenImage(options.image)));
      } catch (error) {
        log.err((error as Error).message);
        process.exitCode = 1;
      }
    });

  launcher
    .command("install <path>")
    .description("Replace the launcher at <path> with this release's")
    .option("--image <reference>", "The image it runs before any configuration exists, by digest")
    .action((path: string, options: { image?: string }) => {
      try {
        replaceAtomically(path, launcherScriptFor(chosenImage(options.image)));
        log.ok(`Installed the openmapx launcher at ${resolve(path)}`);
      } catch (error) {
        log.err((error as Error).message);
        process.exitCode = 1;
      }
    });
}
