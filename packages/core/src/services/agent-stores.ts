import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { agentStatePaths } from "./agent-state";
import { integrationRecordsDirectory } from "./integration-records";

/**
 * A directory of this user's own, kept owner-only; anything else there,
 * a file, a link or another user's directory, is refused.
 */
function ensureStoreDirectory(path: string, uid: number): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stats = lstatSync(path);
  if (!stats.isDirectory() || stats.isSymbolicLink() || stats.uid !== uid) {
    throw new Error(`The host store at ${path} is not its own directory`);
  }
  chmodSync(path, 0o700);
}

/**
 * Makes sure the host's stores, the community service
 * repositories, the installed integrations and its records of them, exist in
 * its state directory, owner-only, before a configuration generation mounts
 * one of them; Docker would create a missing one as root. Run under the
 * configuration writer lock.
 */
export function prepareAgentStores(infraDir: string, options: { uid?: number } = {}): void {
  const uid = options.uid ?? process.geteuid?.() ?? 0;
  const paths = agentStatePaths(infraDir);
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
  for (const name of [
    "state/host-status",
    "state/ops-agent/release-updates",
    "state/ops-agent/backup-status",
    "backups",
  ])
    ensureStoreDirectory(join(infraDir, name), uid);
  ensureStoreDirectory(paths.community, uid);
  ensureStoreDirectory(paths.extensions, uid);
  ensureStoreDirectory(paths.customIntegrations, uid);
  ensureStoreDirectory(integrationRecordsDirectory(infraDir), uid);
}
