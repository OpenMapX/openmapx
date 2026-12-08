import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { Command } from "commander";
import { isDigestImage, LAUNCHER_REPLACE_COMMAND } from "../lib/launcher-reexec";
import { LAUNCHER_SCRIPT } from "../lib/launcher-script";
import { log } from "../lib/output";
import { resolveInvocationPath } from "../lib/paths";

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

/**
 * Under the launcher, refuses a target the container cannot write: one whose
 * directory lies outside the instance and the working directory, the two it
 * mounts, or which the instance's owner, the user it runs as, cannot write.
 */
function assertWritableInContainer(target: string, env: NodeJS.ProcessEnv = process.env): void {
  if (env.OPENMAPX_LAUNCHER_VERSION === undefined) return;
  const directory = dirname(target);
  const mounted = [env.OPENMAPX_ROOT_DIR, env.INIT_CWD].filter(
    (path): path is string => path !== undefined && isAbsolute(path),
  );
  const underMount = mounted.some(
    (path) => directory === path || directory.startsWith(`${path.replace(/\/+$/, "")}/`),
  );
  let writable = false;
  if (underMount) {
    try {
      accessSync(directory, constants.W_OK);
      writable = true;
    } catch {
      writable = false;
    }
  }
  if (!writable)
    throw new Error(
      `The launcher's container cannot write ${target}: it mounts only the instance directory and the working directory, and runs as the instance's owner. Replace the launcher on the host instead: ${LAUNCHER_REPLACE_COMMAND}`,
    );
}

/** Writes `contents` beside `target`, executable, and renames it over `target`. */
function replaceAtomically(target: string, contents: string): void {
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
        const script = launcherScriptFor(chosenImage(options.image));
        const target = resolveInvocationPath(path);
        assertWritableInContainer(target);
        replaceAtomically(target, script);
        log.ok(`Installed the openmapx launcher at ${target}`);
      } catch (error) {
        log.err((error as Error).message);
        process.exitCode = 1;
      }
    });
}
