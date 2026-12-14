import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { services as coreServices } from "@openmapx/core/server";
import { log } from "./output";
import { repoPaths } from "./paths";

function parseInfraEnvFile(envFile: string): Record<string, string | undefined> {
  return parseEnv(readFileSync(envFile, "utf8"));
}

/**
 * Populate `process.env` with values from `infra/docker/.env` if the file
 * exists. Shell env values take precedence (Node's built-in loader doesn't
 * overwrite existing keys).
 *
 * Compose itself reads only `infra/docker/.env`, so a shell value that differs
 * from the file changes what the CLI renders but not what the containers get.
 * Each such variable is named in one warning; values are never printed.
 *
 * Only the operator's own file is read: one anyone else could have written is
 * left unread here, and rendering, stack commands and `check` refuse it with
 * the reason.
 */
export function loadInfraEnv(rootDir?: string): void {
  try {
    const paths = repoPaths(rootDir);
    const envFile = join(paths.infraDir, ".env");
    if (existsSync(envFile) && !coreServices.deploymentEnvironmentFileProblem(envFile)) {
      const fileValues = parseInfraEnvFile(envFile);
      // Backup and watchdog commands read these settings directly from the host file.
      const differing = Object.entries(fileValues)
        .filter(
          ([name]) =>
            ![
              "BACKUP_RECIPIENTS",
              "RETENTION_BACKUP_DAYS",
              "BACKUPS_SCHEDULE_TIME",
              "BACKUPS_SCHEDULE_ENABLED",
              "OPERATIONS_WATCHDOG",
            ].includes(name),
        )
        .filter(([name, value]) => process.env[name] !== undefined && process.env[name] !== value)
        .map(([name]) => name)
        .sort();
      process.loadEnvFile(envFile);
      if (differing.length > 0) {
        log.warn(
          `The shell sets ${differing.join(", ")} differently from infra/docker/.env. ` +
            "The CLI uses the shell value, but Compose uses the .env value.",
        );
      }
    }
  } catch {
    // Pre-render calls from outside the repo root (e.g. a global install)
    // can't resolve the infra dir — that's fine, callers then rely on
    // shell env + explicit flags.
  }
}

/**
 * The settings in `infra/docker/.env`, and nothing from this process's
 * environment, as Compose reads them: for the release helper, whose own
 * environment is not the deployment's. Empty without a file; throws, with the
 * reason, for a file someone other than the deployment's user could have
 * written.
 */
export function readInfraEnv(rootDir?: string): Readonly<Record<string, string | undefined>> {
  const envFile = join(repoPaths(rootDir).infraDir, ".env");
  coreServices.assertDeploymentEnvironmentFile(envFile);
  return existsSync(envFile) ? parseInfraEnvFile(envFile) : {};
}
