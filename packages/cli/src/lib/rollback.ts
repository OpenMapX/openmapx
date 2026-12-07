import { services } from "@openmapx/core/server";
import { dockerCompose } from "./docker";
import { repoPaths } from "./paths";

export interface RollbackPlan {
  currentRevisionId: string;
  targetRevisionId: string;
  current: services.GenerationRelease;
  target: services.GenerationRelease;
}

/**
 * The applied generation and the newest retained one that pins another
 * release: the configuration that was applied with the previous release.
 */
export function planRollback(infraDir: string): RollbackPlan {
  const currentRevisionId = services.currentConfigurationGeneration(infraDir);
  if (!currentRevisionId) throw new Error("No configuration has been applied yet");
  const current = services.readGenerationRelease(infraDir, currentRevisionId);
  if (!current)
    throw new Error(
      "The applied configuration pins no release, and rollback compares releases. Pin one with `openmapx compose release` first.",
    );
  const targetRevisionId = services.readPreviousReleaseGeneration(infraDir, currentRevisionId);
  const target = targetRevisionId && services.readGenerationRelease(infraDir, targetRevisionId);
  if (!targetRevisionId || !target)
    throw new Error(
      `No retained configuration pins another release than the applied one (${current.manifest.release}). Rollback returns to the configuration applied with the previous release, and none is retained: no release update was applied, or its configuration was pruned.`,
    );
  return { currentRevisionId, targetRevisionId, current, target };
}

/**
 * Refuses a rollback whose images could run against a newer database schema:
 * the migrator only applies migrations newer than the newest applied one, so
 * an older API would start against the newer schema without complaint. The
 * newest applied migration must not be newer than the target release's
 * recorded migration head.
 */
export function assertDatabaseAllowsRollback(
  plan: RollbackPlan,
  fingerprint: services.DatabaseFingerprint,
): void {
  const head = plan.target.manifest.databaseMigrationHead;
  if (hasMigrationsNewerThan(fingerprint.newestMigrationAt, head))
    throw new Error(
      `The database has migrations newer than release ${plan.target.manifest.release} (its newest is ${head.tag}). Its images would run against a newer schema. Restore a backup taken before the update, or fix forward.`,
    );
}

/**
 * Whether a database whose newest applied migration has `created_at`
 * `newestAppliedMigration` holds migrations newer than a release's migration
 * head. Images of that release would run against a schema they do not know.
 */
export function hasMigrationsNewerThan(
  newestAppliedMigration: number | null,
  head: services.ReleaseDatabaseMigrationHead,
): boolean {
  return newestAppliedMigration !== null && newestAppliedMigration > head.when;
}

/** Adapts the CLI's `dockerCompose` wrapper to core's `ComposeRunner` contract. */
export function cliComposeRunner(rootDir?: string): services.ComposeRunner {
  return async (args) => {
    const execIndex = args.indexOf("exec");
    if (execIndex === -1) {
      throw new Error(`Unexpected docker compose command: ${args.join(" ")}`);
    }
    const result = await dockerCompose([...args.slice(execIndex)], rootDir);
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().split("\n").slice(-1)[0];
      throw new Error(detail ? `exit ${result.exitCode}: ${detail}` : `exit ${result.exitCode}`);
    }
    return { stdout: result.stdout };
  };
}

/** `created_at` of the newest migration the database recorded, or null when it has none. */
export async function readNewestAppliedMigration(rootDir?: string): Promise<number | null> {
  const { infraDir } = repoPaths(rootDir);
  const fingerprint = await services.readDatabaseFingerprint(infraDir, {
    run: cliComposeRunner(rootDir),
    retryForMs: 0,
  });
  return fingerprint.newestMigrationAt;
}
