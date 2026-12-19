import { readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fsyncTrustedDirectory } from "@openmapx/core/release-files";
import { services as coreServices } from "@openmapx/core/server";
import type { BackupManifest } from "../lib/backup-common";
import { CheckFactsError } from "../lib/check-facts";
import {
  checkExitCode,
  collectChecks,
  printCheckReport,
  printFactsBeforeListing,
} from "../lib/check-results";
import { LocalDeadlineExceededError, withLocalDeadline } from "../lib/execution-deadline";
import { PLATFORM_DATABASE } from "../lib/restore-replay";
import { serviceOverrideFiles } from "./backup-restore-instance-kit";
import {
  errorCode,
  type RestoreInstanceStep,
  type RestoreInstanceStepRecord,
  type RestoreRun,
  STOP_AFTER_SWAP_EXIT_CODE,
} from "./backup-restore-instance-types";

/**
 * The ids, and every registered service whose dependencies reach one of
 * them, directly or through another: a generation without the ids cannot
 * hold any of these.
 */
export function dependentClosure(
  registry: Pick<coreServices.ServiceRegistry, "list">,
  serviceIds: readonly string[],
): string[] {
  const services = registry.list();
  const closure = new Set(serviceIds);
  for (let grew = true; grew; ) {
    grew = false;
    for (const { manifest } of services) {
      if (closure.has(manifest.id)) continue;
      const needs = [
        ...(manifest.container.dependsOn ?? []).map((dependency) => dependency.service),
        ...(manifest.selectionDependencies ?? []),
      ];
      if (needs.some((id) => closure.has(id))) {
        closure.add(manifest.id);
        grew = true;
      }
    }
  }
  return [...closure].sort();
}

/** The extension services that request database roles, with their extensions. */
function databaseRoleServices(
  registry: Pick<coreServices.ServiceRegistry, "list">,
): Array<{ serviceId: string; extensionId: string }> {
  return registry
    .list()
    .flatMap((service) =>
      service.extension && (service.manifest.requests?.database?.roles ?? []).length > 0
        ? [{ serviceId: service.manifest.id, extensionId: service.extension.id }]
        : [],
    );
}

/** The kit's platform settings, which step 2 wrote for the first render. */
function restoredPlatform(infraDir: string): coreServices.PlatformConfiguration {
  const path = join(infraDir, coreServices.RESTORE_INSTANCE_PLATFORM_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`infra/docker/${coreServices.RESTORE_INSTANCE_PLATFORM_FILE} cannot be read`);
  }
  const parsed = coreServices.platformConfigurationSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `infra/docker/${coreServices.RESTORE_INSTANCE_PLATFORM_FILE} is not valid in this release`,
    );
  }
  return parsed.data;
}

/**
 * The kit's service settings and secrets, which step 2 wrote for both
 * renders, as render options; none when the kit had none, or once the second
 * render's generation holds them.
 */
function restoredConfiguration(
  infraDir: string,
): { configuration: coreServices.RecoveryKitConfiguration } | Record<string, never> {
  const path = join(infraDir, coreServices.RESTORE_INSTANCE_CONFIGURATION_FILE);
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return {};
    throw new Error(
      `infra/docker/${coreServices.RESTORE_INSTANCE_CONFIGURATION_FILE} cannot be read`,
    );
  }
  return { configuration: coreServices.parseRecoveryKitConfiguration(bytes) };
}

/** Removes the kit's settings and secrets once a generation holds them; a resume renders from it. */
function removeRestoredConfiguration(infraDir: string): void {
  const path = join(infraDir, coreServices.RESTORE_INSTANCE_CONFIGURATION_FILE);
  try {
    unlinkSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  fsyncTrustedDirectory(dirname(path));
}

/** Step 4: the first render, without the extension services whose roles do not exist yet. */
async function firstRender(run: RestoreRun): Promise<void> {
  const { release } = run;
  const registry = await run.deps.registry();
  const excluded = dependentClosure(
    registry,
    databaseRoleServices(registry).map((entry) => entry.serviceId),
  );
  if (excluded.length > 0) {
    run.deps.print(`Leaving out until their roles exist: ${excluded.join(", ")}`);
  }
  await run.deps.render({
    platform: restoredPlatform(run.infraDir),
    ...restoredConfiguration(run.infraDir),
    release,
    ...(excluded.length > 0 ? { excludeServiceIds: excluded } : {}),
    restoreInstanceRunId: run.state.runId,
    pullMissingImages: true,
  });
}

async function composeOrThrow(run: RestoreRun, args: readonly string[]): Promise<void> {
  const code = await run.deps.compose(args);
  if (code !== 0) throw new Error(`docker compose ${args.join(" ")} failed (exit ${code})`);
}

/** How long step 5 waits for the database services to report healthy. */
const DATABASE_HEALTH_WAIT_SECONDS = 600;

/**
 * Step 5: the database servers. The platform's server and every other
 * service with a database in the backup that the generation renders are
 * created and started, and Compose waits until their health checks pass:
 * PostGIS reports healthy only once its image created the platform roles from
 * the rendered files, which `pg_isready` alone would not show.
 */
export async function startDatabases(run: RestoreRun): Promise<void> {
  const rendered = new Set(await run.deps.renderedServices());
  const platform =
    platformDatabaseService(run.backup.manifest) ?? coreServices.CORE_SERVICE_ID.postgis;
  const databases = run.backup.manifest.components.flatMap((component) =>
    component.kind === "database" && component.service !== platform ? [component.service] : [],
  );
  const services = [platform, ...new Set(databases)].filter(
    (id, index) => index === 0 || rendered.has(id),
  );
  await run.deps.ensureImages(services, { withDependencies: false });
  await composeOrThrow(run, [
    "up",
    "-d",
    "--wait",
    "--wait-timeout",
    String(DATABASE_HEALTH_WAIT_SECONDS),
    "--no-deps",
    ...services,
  ]);
  // A backstop: the platform database answers.
  await run.deps.waitForDatabase();
}

/** Step 6: the restored extensions' database roles, with new passwords. */
async function provisionRoles(run: RestoreRun): Promise<void> {
  const extensions = [
    ...new Set(databaseRoleServices(await run.deps.registry()).map((entry) => entry.extensionId)),
  ].sort();
  for (const extensionId of extensions) {
    const { refused } = await run.deps.provisionDatabaseRoles(extensionId);
    const [first] = refused;
    if (first) {
      throw new Error(
        `The database role ${first.role} of extension ${extensionId} was refused (${first.reason})`,
      );
    }
    run.deps.print(`Provisioned the database roles of ${extensionId}`);
  }
}

/** The services of the backup with a database or volume to restore, in its order. */
function dataServices(manifest: BackupManifest): string[] {
  const ids = new Set(
    manifest.components.flatMap((component) =>
      component.kind === "database" || component.kind === "volume" ? [component.service] : [],
    ),
  );
  return manifest.services.map((service) => service.id).filter((id) => ids.has(id));
}

/** The service holding the platform database in the backup. */
function platformDatabaseService(manifest: BackupManifest): string | null {
  for (const component of manifest.components) {
    if (component.kind === "database" && component.postgresDb === PLATFORM_DATABASE) {
      return component.service;
    }
  }
  return null;
}

/**
 * Step 7: the data, under the backup-store lock. A resume finds out from the
 * live platform database how far an earlier attempt got: a marker of this
 * backup means the swap happened, so the other services' data is restored
 * again and only the replay remains; a recorded restore and no marker means
 * the step finished.
 */
async function restoreData(run: RestoreRun): Promise<void> {
  const { deps, infraDir, input, backup } = run;
  const { manifest, name } = backup;
  const services = dataServices(manifest);
  const platformService = platformDatabaseService(manifest);
  const onSwapped = (database: string) => {
    if (input.stopAfterSwap && database === PLATFORM_DATABASE) deps.exit(STOP_AFTER_SWAP_EXIT_CODE);
  };
  const restore = (serviceIds: string[]) =>
    deps.restoreBackup(infraDir, {
      backupId: name,
      serviceIds,
      stopRunning: true,
      leaveStopped: false,
      onSwapped,
    });
  await deps.withBackupStoreLock(async () => {
    if (input.resume) {
      const live = await deps.liveRestore(name);
      if (live.marker !== null && live.marker !== name) {
        throw new Error(
          `The live platform database waits for the replay of backup ${live.marker}, not ${name}; reset and start again`,
        );
      }
      if (live.marker === name) {
        deps.print(
          "The data was swapped in before the interruption; restoring the rest, then replaying",
        );
        await deps.dropPreviousDatabases(name);
        const others = services.filter((id) => id !== platformService);
        if (others.length > 0) await restore(others);
        await deps.replay({
          backup: name,
          createdAt: manifest.createdAt,
          serviceId: platformService ?? coreServices.CORE_SERVICE_ID.postgis,
        });
        return;
      }
      if (live.recorded) {
        deps.print(`The live platform database already recorded the restore of ${name}`);
        return;
      }
    }
    await deps.dropPreviousDatabases(name);
    if (services.length > 0) await restore(services);
  });
}

/**
 * Step 8: the second render with the full selection, then the start. The
 * first render left out the extension services, and their settings with
 * them, so this one reads the kit's again; its generation then holds them.
 */
async function renderAndStart(run: RestoreRun): Promise<void> {
  await serviceOverrideFiles(run, true);
  const { release } = run;
  const { enabledServiceIds } = await run.deps.render({
    ...restoredConfiguration(run.infraDir),
    release,
    restoreInstanceRunId: run.state.runId,
    pullMissingImages: true,
  });
  removeRestoredConfiguration(run.infraDir);
  if (enabledServiceIds.length === 0) return;
  await run.deps.ensureImages(enabledServiceIds, { withDependencies: true });
  await run.deps.applyHardlinksBeforeStart();
  await serviceOverrideFiles(run, true);
  run.deps.verifyRenderedOverrides(
    run.infraDir,
    coreServices.currentConfigurationGeneration(run.infraDir),
  );
  await composeOrThrow(run, ["up", "-d", ...enabledServiceIds]);
  await run.deps.reconcileExtensions(run.infraDir);
}

/** What step 9 records beside `at`. */
type CheckRecord = Required<Pick<RestoreInstanceStepRecord, "failedChecks">> &
  Pick<RestoreInstanceStepRecord, "problem">;

/**
 * Step 9: the checks of `openmapx check`, run in this process, which report
 * and never refuse. Records the ids of the failed checks, and a one-line
 * problem when the checks could not be read.
 */
async function checkInstance(run: RestoreRun): Promise<CheckRecord> {
  const { deps } = run;
  let recorded: CheckRecord;
  try {
    const facts = await withLocalDeadline(10 * 60_000, () => deps.checkFacts());
    const checks = collectChecks(facts);
    printCheckReport(facts, checks, { probe: true });
    recorded = { failedChecks: checks.filter((c) => c.status === "fail").map((c) => c.id) };
    if (checkExitCode(checks) !== 0)
      deps.error(`The checks found failures: ${recorded.failedChecks.join(", ")}`);
  } catch (error) {
    if (error instanceof CheckFactsError) printFactsBeforeListing(error.before);
    const problem = oneLineProblem(
      error instanceof LocalDeadlineExceededError
        ? "The checks did not finish within 10 minutes"
        : error instanceof Error
          ? error.message
          : String(error),
    );
    deps.error(`The checks could not run: ${problem}`);
    recorded = { failedChecks: [], problem };
  }
  deps.print(
    "A backup holds no engine datasets: rebuild those `openmapx data status` lists as missing.",
  );
  const status = await deps.runCli(["data", "status"]);
  if (status !== 0) deps.error(`openmapx data status failed (exit ${status})`);
  return recorded;
}

/** An error's first line, bounded as the progress file records it. */
function oneLineProblem(message: string): string {
  const line =
    message
      .split("\n")
      .find((entry) => entry.trim() !== "")
      ?.trim() ?? "";
  const problem = line === "" ? "unknown error" : line;
  const max = coreServices.RESTORE_INSTANCE_PROBLEM_MAX_LENGTH;
  return problem.length <= max ? problem : `${problem.slice(0, max - 1)}…`;
}

/** The steps under the host lease, in order; step 9 returns what its record holds beside `at`. */
export const LEASED_STEPS: ReadonlyArray<{
  step: RestoreInstanceStep;
  title: string;
  run: (run: RestoreRun) => Promise<void | CheckRecord>;
}> = [
  { step: "4", title: "first render", run: firstRender },
  { step: "5", title: "database servers", run: startDatabases },
  { step: "6", title: "extension roles", run: provisionRoles },
  { step: "7", title: "data", run: restoreData },
  { step: "8", title: "second render and start", run: renderAndStart },
  { step: "9", title: "check", run: checkInstance },
];
