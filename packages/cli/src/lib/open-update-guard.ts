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
 * stopping and restarting services, `compose down`, `backup create`,
 * `backup verify` (which writes only its check record), `backup export`
 * (which writes a file outside the store) and `backup import` (which adds a
 * backup under a name not yet in the store and replaces none), the
 * `control` exits (`status`, `clear`, `resolve`, `safe-mode`), every read, and
 * the data-manager's own data steps. Commands that go through the
 * administrative API (`ext …`) are refused there.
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
  "integrations install": () => true,
  "integrations remove": () => true,
  "data import": () => true,
  "data update": () => true,
  "data link": () => true,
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
  const guidance = `openmapx ${action} is refused: update ${open.update.updateId} to ${open.update.to.releaseId} is open. Run openmapx update status, then finish it with openmapx update finish`;
  return open.update.backupId === null
    ? `${guidance}.`
    : `${guidance} or return to ${open.update.from.releaseId} with openmapx update revert.`;
}

/**
 * Refuses, before its action runs, a host command that would change the
 * configuration while an update is open. The operations agent's fixed CLI is
 * fenced by the agent itself. Backup restore, delete and prune also check
 * under the store lock, since an update may be published while they wait.
 */
export function installOpenUpdateGuard(program: Command): void {
  program.hook("preAction", (_command, action) => {
    if (runsInAgent() || !refusedWhileUpdateOpen(action)) return;
    const refusal = openUpdateRefusal(repoPaths().infraDir, commandPath(action));
    if (refusal) action.error(refusal);
  });
}
