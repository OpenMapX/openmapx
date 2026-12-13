/** Which Docker invocations scenarios count as effects: those that change the
 * stack's containers, images or database. Three kinds of invocation that
 * `isEffect` names by their command change none of them: the operations
 * fixed reads of database state, backup eligibility or a release fence
 * through `compose exec`; a release plan, a candidate's helper
 * the agent starts in plan mode and removes once it wrote its plan; and an
 * operator's launch of the OpenMapX CLI, the launcher's `docker run` of an
 * ops-agent image, whose own commands are counted instead. */
import { basename, dirname } from "node:path";
import { itemAt } from "@openmapx/core/item-at";
import { RELEASE_HELPER_ENTRY } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { isEffect } from "./engine";
import { releaseFenceCommand } from "./release-fence";

/** Compose's global flags that name the project, its directory and its files. */
const COMPOSE_PROJECT_FLAGS = new Set([
  "-p",
  "--project-name",
  "--project-directory",
  "--env-file",
  "-f",
  "--file",
]);

/** The fingerprint read's arguments after Compose's global flags, as the
 * agent's own code builds them. */
async function databaseFingerprintRead(): Promise<readonly string[]> {
  let read: readonly string[] | undefined;
  await services.readDatabaseFingerprint("/", {
    retryForMs: 0,
    run: async (args) => {
      read = [...args];
      return { stdout: "0|0|" };
    },
  });
  if (!read) throw new Error("The database fingerprint read ran no Compose command");
  return read;
}

const DATABASE_FINGERPRINT_READ = await databaseFingerprintRead();
/** A backup's read before it stops or dumps anything: the same `psql` with its own SELECT. */
const BACKUP_DATABASE_STATE_READ = [
  ...DATABASE_FINGERPRINT_READ.slice(0, -1),
  services.BACKUP_DATABASE_STATE_SQL,
];

const HOST_BACKUP_STATE_READ = [
  ...DATABASE_FINGERPRINT_READ.slice(0, -1),
  services.HOST_UPDATE_BACKUP_DATABASE_STATE_SQL,
];

function isRead(args: readonly string[], read: readonly string[]): boolean {
  const global = args.slice(1, args.length - read.length);
  if (args[0] !== "compose" || args.length <= read.length || global.length % 2 !== 0) return false;
  for (let index = 0; index < global.length; index += 2)
    if (!COMPOSE_PROJECT_FLAGS.has(itemAt(global, index))) return false;
  return read.every((value, index) => args[global.length + 1 + index] === value);
}

/**
 * Whether `args` are exactly the database fingerprint read or a backup's
 * database state read: `docker compose exec` of one fixed SELECT in the
 * PostgreSQL service, which the engine answers in a read-only transaction.
 */
export function isDatabaseFingerprintRead(args: readonly string[]): boolean {
  if (
    isRead(args, DATABASE_FINGERPRINT_READ) ||
    isRead(args, BACKUP_DATABASE_STATE_READ) ||
    isRead(args, HOST_BACKUP_STATE_READ)
  )
    return true;
  const psql = args.indexOf("psql");
  if (psql < 0) return false;
  const flags = args.slice(psql + 1);
  return (
    releaseFenceCommand(flags)?.readOnly === true &&
    isRead(args, [
      ...DATABASE_FINGERPRINT_READ.slice(0, DATABASE_FINGERPRINT_READ.indexOf("psql") + 1),
      ...flags,
    ])
  );
}

/** The value a `docker run` gives `name` with `--env name=value`. */
function runEnv(args: readonly string[], name: string): string | undefined {
  for (const [index, arg] of args.entries()) {
    const value = arg === "--env" || arg === "-e" ? args[index + 1] : undefined;
    if (value?.startsWith(`${name}=`)) return value.slice(name.length + 1);
  }
  return undefined;
}

/**
 * The container name of a `docker run` that starts a candidate's release
 * helper in plan mode, or undefined for any other invocation. Its attempt
 * file is a plan's `attempt.json`, which the helper runs only as a plan: it
 * writes its `plan.json` and changes nothing else.
 */
export function releasePlanContainer(args: readonly string[]): string | undefined {
  if (!(args[0] === "run" || (args[0] === "container" && args[1] === "run"))) return undefined;
  if (args.at(-1) !== RELEASE_HELPER_ENTRY) return undefined;
  const attempt = runEnv(args, "OPENMAPX_RELEASE_HELPER_ATTEMPT") ?? "";
  const digest = basename(dirname(attempt));
  if (basename(attempt) !== "attempt.json" || !/^[a-f0-9]{64}$/.test(digest)) return undefined;
  if (!dirname(attempt).endsWith(services.releasePlanDirectory("/", digest))) return undefined;
  const name = args.includes("--name") ? args[args.indexOf("--name") + 1] : undefined;
  return name?.startsWith("openmapx-release-helper-") ? name : undefined;
}

/** An update's attempt file name, `attempt-<n>.json`. */
const UPDATE_ATTEMPT_FILE = /^attempt-[1-9][0-9]{0,5}\.json$/;
const UPDATE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Whether `args` are a `docker run` that starts a candidate's release helper
 * to change the stack: an update's attempt (`apply` or `resolve`), whose
 * attempt file is an `attempt-<n>.json` in its update's directory. Such a
 * launch is an effect.
 */
export function releaseHelperLaunch(args: readonly string[]): boolean {
  if (!(args[0] === "run" || (args[0] === "container" && args[1] === "run"))) return false;
  if (args.at(-1) !== RELEASE_HELPER_ENTRY) return false;
  const attempt = runEnv(args, "OPENMAPX_RELEASE_HELPER_ATTEMPT") ?? "";
  const updateId = basename(dirname(attempt));
  if (!UPDATE_ATTEMPT_FILE.test(basename(attempt)) || !UPDATE_ID.test(updateId)) return false;
  if (!dirname(attempt).endsWith(services.releaseUpdateDirectory("/", updateId))) return false;
  const name = args.includes("--name") ? args[args.indexOf("--name") + 1] : undefined;
  return name?.startsWith("openmapx-release-helper-") ?? false;
}

/** The CLI the launcher runs in an ops-agent image, by its absolute path in
 * the image (`packages/cli/launcher/openmapx` and `launcher-reexec.ts`). */
export const OPERATOR_CLI_ENTRY = "/app/apps/ops-agent/dist/cli.mjs";

/**
 * Whether `args` are the launcher's `docker run` of the OpenMapX CLI: the
 * host script's or a re-execution in another release, both of the form
 * `run … --entrypoint /sbin/tini <image> -- node <CLI entry> <command>…`.
 * Such a run changes nothing itself; the commands the CLI then sends are
 * counted as its own invocations.
 */
export function operatorLaunch(args: readonly string[]): boolean {
  if (!(args[0] === "run" || (args[0] === "container" && args[1] === "run"))) return false;
  const entrypoint = args.indexOf("--entrypoint");
  const entry = args.indexOf(OPERATOR_CLI_ENTRY);
  return (
    entrypoint > 0 &&
    args[entrypoint + 1] === "/sbin/tini" &&
    entry > entrypoint &&
    args[entry - 1] === "node" &&
    args[entry - 2] === "--"
  );
}

/**
 * Whether `args` change the stack's containers, images or database, given
 * the invocations before them: neither the fingerprint read nor a release
 * plan's launch does, nor an operator's launch of the CLI, nor stopping or
 * removing a plan's own container.
 */
export function changesStack(
  args: readonly string[],
  trace: readonly { args: readonly string[] }[],
): boolean {
  if (!isEffect(args) || isDatabaseFingerprintRead(args)) return false;
  if (releasePlanContainer(args) !== undefined || operatorLaunch(args)) return false;
  const words = args[0] === "container" ? args.slice(1) : args;
  if (!["rm", "stop", "kill"].includes(words[0] ?? "")) return true;
  const targets: string[] = [];
  for (let index = 1; index < words.length; index++) {
    const word = itemAt(words, index);
    if (["-t", "--time", "-s", "--signal"].includes(word)) index++;
    else if (!word.startsWith("-")) targets.push(word);
  }
  const plans = new Set(trace.flatMap((invocation) => releasePlanContainer(invocation.args) ?? []));
  return targets.length === 0 || targets.some((target) => !plans.has(target));
}
