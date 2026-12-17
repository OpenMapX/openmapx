import type { ReleaseProgress, ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import type { Command } from "commander";
import { runsInAgent } from "./agent-integrations";
import { repoPaths } from "./paths";

/**
 * Host commands that change the configuration, the containers it starts, or
 * the data and backups an open update returns to. While an update is open,
 * only `openmapx update finish` and `openmapx update revert` may change them:
 * a generation committed or made current in between is one neither of them
 * expects, and a restored or deleted backup is not the one revert restores.
 *
 * Left out, because they change no configuration and recreate nothing:
 * stopping and restarting services, `compose down`,
 * `backup verify` (which writes only its check record), `backup export`
 * (which writes a file outside the store) and `backup import` (which adds a
 * backup under a name not yet in the store and replaces none), the
 * `control` exits (`status`, `clear`, `resolve`, `safe-mode`), every read, and
 * the data-manager's own data steps. Host extension reviews depend on
 * the installed API and applied generation, so they wait for the update too.
 * `compose rotate-redis-password` requires stopped clients and rewrites
 * credentials without creating a generation.
 */
const REFUSED_WHILE_UPDATE_OPEN: Record<string, (options: Record<string, unknown>) => boolean> = {
  "compose render": () => true,
  "compose up": () => true,
  "compose pull": () => true,
  // `--status` and `--check` only read.
  "compose release": (options) => options.status !== true && options.check !== true,
  "control rollback": () => true,
  // An open update is finished or reverted, never followed by another.
  "update apply": () => true,
  "system converge": () => true,
  "services enable": () => true,
  "services disable": () => true,
  "services start": () => true,
  "services update": () => true,
  "services build": () => true,
  "services build-all": () => true,
  "extensions settings": () => true,
  "extensions recover": () => true,
  "extensions enable": () => true,
  "extensions disable": () => true,
  "extensions remove": () => true,
  "extensions purge": () => true,
  "extensions preview": () => true,
  "extensions install": () => true,
  "extensions update": () => true,
  "integrations install": () => true,
  "integrations remove": () => true,
  "data openfreemap download": () => true,
  "data openfreemap refresh": () => true,
  "data openfreemap activate": () => true,
  "data openfreemap rollback": () => true,
  "data openfreemap recover": () => true,
  "data openfreemap prune": () => true,
  "data tachyon download": () => true,
  "data tachyon rollback": () => true,
  "data tachyon refresh": () => true,
  "data import": () => true,
  "data update": () => true,
  "data link": () => true,
  "backup create": () => true,
  "backup restore": () => true,
  "backup delete": () => true,
  "backup prune": () => true,
};

/** The command's words below the program, such as `compose render`. */
function commandPath(command: Command): string {
  const names: string[] = [];
  for (let current: Command | null = command; current?.parent; current = current.parent)
    names.unshift(current.name());
  return names.join(" ");
}

/** Whether `command`, with the options it was given, is refused while an update is open. */
export function refusedWhileUpdateOpen(command: Command): boolean {
  return REFUSED_WHILE_UPDATE_OPEN[commandPath(command)]?.(command.opts()) ?? false;
}

/** The commands that may end an open update. */
export interface OpenUpdateExits {
  finish: boolean;
  revert: boolean;
  /** A revert of the update passed its first step, so only `update revert` continues it. */
  revertRequired: boolean;
}

/**
 * Which of `update finish` and `update revert` may end the open update: only
 * revert once a revert of it passed its first step, since finish refuses
 * then; otherwise finish, and revert when a pre-update backup was taken.
 * Attempt files that cannot be read count as no interrupted revert: each
 * command checks again before it changes anything.
 */
export function openUpdateExits(
  infraDir: string,
  open: { update: ReleaseUpdateRecord; progress: ReleaseProgress | null },
): OpenUpdateExits {
  let revertRequired: boolean;
  try {
    revertRequired = services.releaseRevertRequired(infraDir, open.update.updateId, open.progress);
  } catch {
    revertRequired = false;
  }
  return revertRequired
    ? { finish: false, revert: true, revertRequired }
    : { finish: true, revert: open.update.backupId !== null, revertRequired };
}

/** The commands of `exits`, as the operator runs them. */
export function exitCommands(exits: OpenUpdateExits): string {
  return [
    exits.finish ? "openmapx update finish" : null,
    exits.revert ? "openmapx update revert" : null,
  ]
    .filter((command) => command !== null)
    .join(" or ");
}

/**
 * Why `action` may not run now, or null: an update is open, or the update
 * records cannot be read, so one may be. Reads files only.
 */
export function openUpdateRefusal(infraDir: string, action: string): string | null {
  let open: ReturnType<typeof services.openReleaseUpdate>;
  try {
    open = services.openReleaseUpdate(infraDir);
  } catch (error) {
    return `openmapx ${action} is refused: the release update records cannot be read (${error instanceof Error ? error.message : String(error)}), so an update may be open. Run openmapx update status, then end the update with openmapx update finish or openmapx update revert.`;
  }
  if (!open) return null;
  const { update } = open;
  const refused = `openmapx ${action} is refused: update ${update.updateId} to ${update.to.releaseId} is open`;
  const exits = openUpdateExits(infraDir, open);
  if (exits.revertRequired)
    return `${refused} and its revert was interrupted. Run openmapx update status, then continue the return to ${update.from.releaseId} with openmapx update revert.`;
  const guidance = `${refused}. Run openmapx update status, then finish it with openmapx update finish`;
  return exits.revert
    ? `${guidance} or return to ${update.from.releaseId} with openmapx update revert.`
    : `${guidance}.`;
}

/**
 * Refuses, before its action runs, a host command that would change the
 * configuration while an update is open. The agent checks its own admissions.
 * Backup creation (including the agent's), restore, delete and prune check
 * under the store lock, since an update may be published while they wait.
 */
export function installOpenUpdateGuard(program: Command): void {
  program.hook("preAction", (_command, action) => {
    if (runsInAgent() || !refusedWhileUpdateOpen(action)) return;
    const refusal = openUpdateRefusal(repoPaths().infraDir, commandPath(action));
    if (refusal) action.error(refusal);
  });
}
