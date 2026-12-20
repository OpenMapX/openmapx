import { createHash } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  leaseStoreDirectory,
  openLeaseStore,
  type StoredLeaseRecord,
} from "@openmapx/core/build-artifacts";
import { canonicalJson } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import type { Command } from "commander";
import { RESTORE_TEST_LOCK_NAME } from "../lib/backup-restore-test";
import { appendControlAudit, controlAuditPath } from "../lib/control-audit";
import { completeCliCommand } from "../lib/control-context";
import { settleMaintenanceFence } from "../lib/control-resolve";
import { dockerCompose, dockerComposeStream, engineDocker } from "../lib/docker";
import { applyGeneratedHardlinksBeforeStart } from "../lib/hardlinks";
import { leasedHostEffect } from "../lib/host-effect";
import { environmentWarning } from "../lib/host-release-attempt";
import { readInfraEnv } from "../lib/infra-env";
import { openUpdateRefusal } from "../lib/open-update-guard";
import { log } from "../lib/output";
import { repoPaths } from "../lib/paths";
import { ensurePlatformPrivateDirectory } from "../lib/platform-secret-files";
import { isHostReleaseLease, resolveReleaseData } from "../lib/release-data-admission";
import {
  assertDatabaseAllowsRollback,
  cliComposeRunner,
  planRollback,
  rollbackRecreateOrder,
} from "../lib/rollback";
import {
  pullRollbackImages,
  readRollbackContainers,
  readRollbackDrift,
} from "../lib/rollback-host";

/**
 * The operator exit for the update system: what the agent's store believes is
 * held, and the two host-only ways to end an operation whose outcome is
 * unknown. Every clear and resolve is appended to an audit file in the
 * agent's state and printed.
 */
const LOCKS = {
  leases: () => join(leaseStoreDirectory(repoPaths().infraDir), "leases.lock"),
  writer: () => services.configurationWriterLockPath(repoPaths().infraDir),
  backups: () => services.backupStoreLockPath(repoPaths().infraDir),
  [RESTORE_TEST_LOCK_NAME]: () =>
    join(repoPaths().infraDir, services.BACKUP_RESTORE_TEST_LOCK_FILE),
} as const;

/**
 * A busy message names an installation lock, or its reclaim guard, by its file;
 * the short name works too. Other lock files use their absolute path.
 */
function lockPath(value: string): string {
  const name = value.replace(/\.reclaim$/, "");
  const known = Object.entries(LOCKS).find(
    ([short, path]) => name === short || name === basename(path()),
  );
  if (known) return known[1]();
  if (isAbsolute(name) && /^\..+\.lock$/.test(basename(name))) return name;
  throw new Error(`Unknown lock ${value}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function store() {
  return openLeaseStore({
    directory: leaseStoreDirectory(repoPaths().infraDir),
    purpose: "host-cli",
  });
}

/** Replaces `path` in one rename, so a reader sees the old file or the whole new one. */
function writeFileAtomically(path: string, text: string): void {
  const temporary = `${path}.${process.pid}.tmp`;
  const fd = openSync(temporary, "w", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
  const directory = openSync(dirname(path), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

/**
 * Forgets the unclean exits the API counted towards automatic safe mode, so
 * leaving safe mode does not turn it on again at the next start. The rest of
 * the marker stays: a running API writes its own part of it, and how the last
 * process ended still counts. A malformed marker counts as empty to the API
 * and is removed.
 */
function forgetUncleanExits(path: string): void {
  let marker: unknown;
  try {
    marker = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") rmSync(path, { force: true });
    return;
  }
  if (
    marker === null ||
    typeof marker !== "object" ||
    Array.isArray(marker) ||
    (marker as { version?: unknown }).version !== 1
  ) {
    rmSync(path, { force: true });
    return;
  }
  writeFileAtomically(path, `${JSON.stringify({ ...marker, uncleanExits: [] }, null, 2)}\n`);
}

function audit(entry: Record<string, unknown>): void {
  appendControlAudit(repoPaths().infraDir, entry);
}

function describe(lease: StoredLeaseRecord): string[] {
  const lines = [
    `${lease.owner.executor} ${lease.ownerKind} ${lease.owner.operationKey} (${lease.state})`,
    `  lease ${lease.leaseId}, since ${new Date(lease.createdAt).toISOString()}`,
    `  targets: ${lease.targets.join(", ")}`,
  ];
  for (const child of lease.children)
    lines.push(
      `  child ${child.kind} ${child.execution.operationKey} → ${child.recipient} (${child.state}${child.settlement ? `, ${child.settlement.outcome}` : ""})`,
    );
  return lines;
}

/** What Docker says runs for the targets, printed before anything is changed. */
async function printLive(targets: readonly string[]): Promise<void> {
  const result = await dockerCompose(["ps", "--all", "--format", "{{.Service}} {{.State}}"]);
  const rows = result.exitCode === 0 ? result.stdout.split("\n").filter(Boolean) : [];
  log.info("Containers of the held targets, as Docker reports them now:");
  for (const target of targets) {
    const row = rows.find((value) => value.split(" ")[0] === target);
    log.info(`  ${target}: ${row ? row.split(" ").slice(1).join(" ") : "no container"}`);
  }
}

function findLease(operationKey: string): StoredLeaseRecord {
  const lease = store()
    .list()
    .find(
      (value) =>
        value.owner.operationKey === operationKey ||
        value.children.some((child) => child.execution.operationKey === operationKey),
    );
  if (!lease) throw new Error(`No lease names operation ${operationKey}`);
  return lease;
}

interface AuditEntry {
  action?: string;
  operationKey?: string;
  lease?: StoredLeaseRecord | null;
}

function readAudit(): AuditEntry[] {
  try {
    return readFileSync(controlAuditPath(repoPaths().infraDir), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AuditEntry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * A maintenance root an operator cleared, from the audit file: its fence can
 * still be settled with `control resolve`.
 */
function clearedMaintenance(operationKey: string): StoredLeaseRecord | undefined {
  return readAudit()
    .reverse()
    .find(
      (entry) =>
        entry.action === "clear" &&
        entry.lease?.owner.operationKey === operationKey &&
        entry.lease.ownerKind === "configurationMaintenance.prepare",
    )?.lease as StoredLeaseRecord | undefined;
}

function hasFence(lease: StoredLeaseRecord): boolean {
  return lease.children.some((child) => child.phase === "configuration-fence");
}

function readJournal(): {
  operationKey: string;
  kind: string;
  state: string;
  errorClass?: string;
}[] {
  try {
    const journal = JSON.parse(
      readFileSync(services.hostStatePaths(repoPaths().infraDir).journal, "utf8"),
    ) as {
      jobs?: {
        operationKey: string;
        operation: { kind: string };
        state: string;
        errorClass?: string;
      }[];
    };
    return (journal.jobs ?? []).map((job) => ({
      operationKey: job.operationKey,
      kind: job.operation.kind,
      state: job.state,
      errorClass: job.errorClass,
    }));
  } catch {
    return [];
  }
}

/** The one line naming an open update, or why update records cannot be read; null when none is open. */
function openUpdateLine(infraDir: string): string | null {
  try {
    const open = services.openReleaseUpdate(infraDir);
    return open
      ? `Update ${open.update.updateId} to ${open.update.to.releaseId} is open: run openmapx update status.`
      : null;
  } catch (error) {
    return `The release update records cannot be read (${error instanceof Error ? error.message : String(error)}): run openmapx update status.`;
  }
}

export function registerControlCommands(program: Command): void {
  const control = program
    .command("control")
    .description("Inspect and end held update-system operations (host only)");

  control
    .command("status")
    .description("Show held leases, unfinished operations and lock holders")
    .action(() => {
      const update = openUpdateLine(repoPaths().infraDir);
      if (update) log.info(update);
      const leases = store().list();
      log.info(leases.length ? "Held leases:" : "No leases are held.");
      for (const lease of leases) for (const line of describe(lease)) log.info(line);
      // An operation an operator resolved or cleared stays in the agent's journal
      // until it is pruned; the audit file records that it was ended.
      const ended = new Set(
        readAudit()
          .filter((entry) => entry.action === "resolve" || entry.action === "clear")
          .flatMap((entry) => [entry.operationKey, entry.lease?.owner.operationKey]),
      );
      const open = readJournal().filter(
        (job) =>
          !ended.has(job.operationKey) &&
          (["queued", "running", "termination_pending"].includes(job.state) ||
            job.errorClass === "recovery_required"),
      );
      if (open.length) {
        log.info("Agent operations without a final outcome:");
        for (const job of open)
          log.info(`  ${job.kind} ${job.operationKey} (${job.errorClass ?? job.state})`);
      }
      for (const [name, path] of Object.entries(LOCKS)) {
        const holder = services.readLockHolder(path());
        if (holder)
          log.info(
            `Lock ${name} held by ${holder.purpose} (${services.lockHolderDetails(holder)})`,
          );
      }
      completeCliCommand(0);
    });

  control
    .command("clear")
    .description("Drop the lease of an operation, or a lock, whose holder is gone")
    .option("--op <key>", "Operation key that owns or appears in the lease")
    .option(
      "--lock <name>",
      `Lock to clear: ${Object.keys(LOCKS).join(", ")}, or the name a busy message prints`,
    )
    .action(async (options: { op?: string; lock?: string }) => {
      if (options.lock) {
        const path = lockPath(options.lock);
        const holder = services.clearRecoverableLock(path);
        audit({ action: "clear-lock", lock: options.lock, holder: holder ?? null });
        completeCliCommand(0);
      }
      if (!options.op) throw new Error("Pass --op <key> or --lock <name>");
      const lease = findLease(options.op);
      if (isHostReleaseLease(lease))
        throw Error(
          `The update may still be holding data jobs. Check openmapx update status. If the launcher has stopped, use openmapx control resolve --op ${lease.owner.operationKey} --as committed|failed so the data hold is handled too.`,
        );
      for (const line of describe(lease)) log.info(line);
      await printLive(lease.targets);
      const removed = await store().update((leases) => {
        const index = leases.findIndex((value) => value.leaseId === lease.leaseId);
        return index < 0 ? undefined : leases.splice(index, 1)[0];
      });
      audit({ action: "clear", operationKey: options.op, lease: removed ?? null });
      if (lease.ownerKind === "configurationMaintenance.prepare" && hasFence(lease))
        log.warn(
          `The data-manager's configuration fence of this maintenance stays prepared and keeps refusing data jobs until \`openmapx control resolve --op ${lease.owner.operationKey} --as committed|failed\` settles it.`,
        );
      completeCliCommand(0);
    });

  control
    .command("resolve")
    .description("Record the outcome of an operation whose outcome is unknown, and release it")
    .requiredOption("--op <key>", "Operation key that owns the lease")
    .requiredOption("--as <outcome>", "committed or failed")
    .action(async (options: { op: string; as: string }) => {
      if (options.as !== "committed" && options.as !== "failed")
        throw new Error("--as must be committed or failed");
      const cleared = store()
        .list()
        .some((value) => value.owner.operationKey === options.op)
        ? undefined
        : clearedMaintenance(options.op);
      const lease = cleared ?? findLease(options.op);
      if (lease.owner.operationKey !== options.op)
        throw new Error("Resolve the operation that owns the lease");
      if (lease.owner.executor === "data-manager")
        throw new Error(
          `Data-manager settles its own jobs when it starts and during recovery; resolving its lease here would leave its job unsettled. If data-manager cannot settle it, release the targets with \`openmapx control clear --op ${options.op}\`.`,
        );
      for (const line of describe(lease)) log.info(line);
      await printLive(lease.targets);
      // A maintenance root also holds the data-manager fence; the same idempotent
      // settle the agent uses releases it.
      if (lease.ownerKind === "configurationMaintenance.prepare")
        await settleMaintenanceFence(repoPaths().infraDir, lease, options.as);
      if (isHostReleaseLease(lease)) await resolveReleaseData(repoPaths().infraDir, lease);
      const outcome: "committed" | "contained" =
        options.as === "committed" ? "committed" : "contained";
      const evidence = (identity: StoredLeaseRecord["owner"]) => ({
        identity,
        outcome,
        publication: "committed" as const,
        terminalReceiptDigest: createHash("sha256")
          .update(
            canonicalJson({
              kind: "operator-resolution",
              operationKey: options.op,
              as: options.as,
            }),
          )
          .digest("hex"),
      });
      await store().update((leases) => {
        const current = leases.find((value) => value.leaseId === lease.leaseId);
        if (!current) return;
        for (const child of current.children)
          if (child.state !== "settled") {
            child.state = "settled";
            child.settlement = evidence(child.execution);
          }
        current.state = "settled";
        current.settlement = evidence(current.owner);
        leases.splice(leases.indexOf(current), 1);
      });
      audit({ action: "resolve", operationKey: options.op, as: options.as, lease });
      completeCliCommand(0);
    });

  control
    .command("safe-mode <state>")
    .description(
      "Start the API without installed extensions (on) or with them again (off), and restart it",
    )
    .action(async (state: string) => {
      if (state !== "on" && state !== "off") throw new Error("Pass on or off");
      const infraDir = repoPaths().infraDir;
      if (state === "off" && process.env.OPENMAPX_SAFE_MODE === "1") {
        log.err(
          "OPENMAPX_SAFE_MODE=1 is set (in infra/docker/.env or this shell), and it keeps the API in safe mode whatever the file says. Remove it, then run `openmapx compose up`, which recreates the api container with the changed environment.",
        );
        completeCliCommand(1);
      }
      services.assertRunningAsDeploymentUser(
        services.readDeploymentUser(infraDir),
        "Changing safe mode",
      );
      ensurePlatformPrivateDirectory(join(infraDir, "state", "api"));
      const runtimeDir = join(infraDir, "state", "api", "runtime");
      // The file changes first: whatever happens to the restart, the next
      // start of the api service honours it.
      ensurePlatformPrivateDirectory(runtimeDir);
      if (state === "on")
        writeFileAtomically(
          join(runtimeDir, "safe-mode.json"),
          `${JSON.stringify({ mode: "operator" })}\n`,
        );
      else {
        rmSync(join(runtimeDir, "safe-mode.json"), { force: true });
        forgetUncleanExits(join(runtimeDir, "boot-marker.json"));
      }
      const api = services.CORE_SERVICE_ID.api;
      const running = await dockerCompose(["ps", "--status=running", "--services", api]);
      const restarted =
        running.exitCode === 0 && running.stdout.split("\n").some((line) => line.trim() === api);
      let code: number | null = null;
      let failure: string | undefined;
      try {
        code = restarted
          ? await leasedHostEffect("control.safe-mode", [api], async () => {
              const result = await dockerCompose(["restart", api]);
              if (result.exitCode !== 0)
                log.err(`Restarting the api service failed (exit ${result.exitCode})`);
              return result.exitCode;
            })
          : 0;
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        audit({
          action: "safe-mode",
          state,
          restarted,
          exitCode: code,
          ...(failure ? { error: failure } : {}),
        });
      }
      const mode = state;
      if (!restarted)
        log.info(
          `Safe mode is ${mode}. The api service is not running; it starts ${state === "on" ? "in safe mode, without installed extensions" : "with the installed extensions"} the next time it starts.`,
        );
      else if (code === 0)
        log.ok(
          `Safe mode is ${mode}. The api service restarted ${state === "on" ? "without installed extensions" : "with the installed extensions"}.`,
        );
      else
        log.warn(
          `Safe mode is ${mode} for the next start of the api service, which was not restarted. Restart it with \`openmapx services restart api\` once the problem above is solved.`,
        );
      completeCliCommand(code);
    });

  control
    .command("rollback")
    .description(
      "Return to the configuration that was applied with the previous release, and that release",
    )
    .option("--yes", "Roll back; without it the plan is printed and nothing changes")
    .action(async (options: { yes?: boolean }) => {
      const infraDir = repoPaths().infraDir;
      const refusal = openUpdateRefusal(infraDir, "control rollback");
      if (refusal) {
        log.err(refusal);
        completeCliCommand(1);
      }
      const plan = planRollback(infraDir);
      log.info(
        `Applied configuration: ${plan.currentRevisionId} (release ${plan.current.manifest.release})`,
      );
      log.info(
        `Configuration applied with the previous release: ${plan.targetRevisionId} (release ${plan.target.manifest.release})`,
      );
      log.warn(
        "Rolling back returns to that configuration and reverts every configuration change made since: the release selection, the selected services, service configuration and secrets. Services it does not select keep running; stop them with `openmapx services stop <id>`.",
      );
      const checkDatabase = async () => {
        assertDatabaseAllowsRollback(
          plan,
          await services.readDatabaseFingerprint(infraDir, {
            run: cliComposeRunner(),
            retryForMs: 0,
          }),
        );
      };
      await checkDatabase();
      for (const line of environmentWarning(infraDir, plan.targetRevisionId)) log.warn(line);
      if (!options.yes) {
        log.info("Nothing was changed. Run again with --yes to roll back.");
        completeCliCommand(0);
      }
      let code: number | null = null;
      let failure: string | undefined;
      try {
        code = await leasedHostEffect(
          "control.rollback",
          "all",
          async () => {
            await pullRollbackImages(infraDir, plan.targetRevisionId, (line) => log.info(line));
            await services.assertRollbackEngineMajors(
              infraDir,
              plan.targetRevisionId,
              engineDocker,
            );
            const open = openUpdateRefusal(infraDir, "control rollback");
            if (open) throw Error(open);
            await checkDatabase();
            // Compose recreates a service's container by its labels alone. A
            // container another installation created, or a list that cannot be
            // read, refuses the rollback here, while nothing has changed.
            const containers = await readRollbackContainers(infraDir);
            // Renders nothing: the services run the bytes that configuration ran with.
            let moved: Awaited<ReturnType<typeof services.makeGenerationCurrent>>;
            try {
              moved = await services.makeGenerationCurrent(infraDir, plan.targetRevisionId, {
                env: readInfraEnv(),
                expectedCurrentRevisionId: plan.currentRevisionId,
              });
            } catch (error) {
              if (
                !(
                  error instanceof services.ConfigurationGenerationError &&
                  error.result.outcome === "committed"
                )
              )
                throw error;
              failure = errorMessage(error);
              log.err(failure);
              log.err(
                "The pointer moved but publication failed. Fix the cause, restore the current generation's service selection, settle the rollback as shown below, then run openmapx compose up to regenerate routes and start services. Do not run rollback again.",
              );
              return 1;
            }
            log.ok(`The previous configuration is current again → ${plan.targetRevisionId}`);
            const recovery =
              "Fix the cause, settle the rollback as the next line says, then run `openmapx compose up` to start the services. Do not run rollback again, which would look for a release older than the one now current.";
            // From here on the pointer has moved: every failure keeps the services
            // held for the operator instead of releasing them as if nothing changed.
            try {
              if (!moved.routesRestored)
                log.warn(
                  "That configuration was applied before its Traefik routes were kept with it, so the routes stay as they are now. The next configuration change renders them again.",
                );
              await applyGeneratedHardlinksBeforeStart();
              const enabled = services.readAppliedComposeServiceIds(
                infraDir,
                plan.targetRevisionId,
              );
              // Every container is this installation's, as read before the move:
              // recreating every enabled service replaces none of another's.
              let drift: Awaited<ReturnType<typeof readRollbackDrift>> | null;
              try {
                drift = await readRollbackDrift(infraDir, plan.targetRevisionId, containers);
              } catch (error) {
                log.warn(
                  `Which services differ from the previous configuration cannot be read (${errorMessage(error)}), so every service it enables is recreated.`,
                );
                drift = null;
              }
              // Restoring effects: each is attempted even after one fails.
              const failed: string[] = [];
              for (const id of rollbackRecreateOrder(enabled, drift)) {
                try {
                  const exit = await dockerComposeStream([
                    "up",
                    "-d",
                    "--force-recreate",
                    "--no-deps",
                    "--pull",
                    "never",
                    id,
                  ]);
                  if (exit !== 0) {
                    log.err(`Recreating ${id} failed (exit ${exit}).`);
                    failed.push(id);
                  }
                } catch (error) {
                  log.err(`Recreating ${id} failed (${errorMessage(error)}).`);
                  failed.push(id);
                }
              }
              if (failed.length === 0) return 0;
              log.err(
                `The previous configuration is current, but ${failed.join(", ")} did not start from it. ${recovery}`,
              );
              return 1;
            } catch (error) {
              failure = errorMessage(error);
              log.err(failure);
              log.err(
                `The previous configuration is current, but the rollback stopped before every service started from it. ${recovery}`,
              );
              return 1;
            }
          },
          { holdOnFailure: true },
        );
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        audit({
          action: "rollback",
          from: plan.currentRevisionId,
          to: plan.targetRevisionId,
          exitCode: code,
          ...(failure ? { error: failure } : {}),
        });
      }
      completeCliCommand(code);
    });
}
