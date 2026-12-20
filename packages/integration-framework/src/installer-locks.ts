import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, fsyncSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { AnchoredDirectory } from "@openmapx/core/build-artifacts";
import z from "zod/v4";
import {
  applyInstalledModes,
  assertSafeId,
  createStagePath,
  currentIntegrationFingerprint,
  customDir,
  fingerprintPreparedDirectory,
  resolveInstallTarget,
  validateIntegrationContents,
} from "./installer-fs";

declare const componentLockBrand: unique symbol;
export type IntegrationComponentLock = { readonly [componentLockBrand]: true };

interface ComponentLockState {
  rootDir: string;
  id: string;
  transactionId: string;
  identity: { dev: string; ino: string };
}

const componentLocks = new WeakMap<IntegrationComponentLock, ComponentLockState>();

export function componentLockState(lock: IntegrationComponentLock): ComponentLockState {
  const state = componentLocks.get(lock);
  if (!state) throw Error("Unverified integration component lock");
  return state;
}

function componentLockDirectory(state: ComponentLockState): {
  root: AnchoredDirectory;
  locks: AnchoredDirectory;
  directory: AnchoredDirectory;
} {
  const root = new AnchoredDirectory(customDir(state.rootDir));
  let locks: AnchoredDirectory | undefined, directory: AnchoredDirectory | undefined;
  try {
    locks = root.directory(".installation-locks", false, true);
    directory = locks.directory(state.id, false, true);
    const owner = z
      .strictObject({ version: z.literal(1), transactionId: z.uuid() })
      .parse(JSON.parse(directory.read("owner.json", 2048).toString("utf8")));
    if (
      owner.transactionId !== state.transactionId ||
      String(directory.stat.dev) !== state.identity.dev ||
      String(directory.stat.ino) !== state.identity.ino ||
      directory.listBounded(2).length !== 1
    )
      throw Error("Integration component lock ownership changed");
    return { root, locks, directory };
  } catch (error) {
    directory?.close();
    locks?.close();
    root.close();
    throw error;
  }
}

export function acquireIntegrationComponentLock(options: {
  rootDir: string;
  id: string;
  transactionId?: string;
}): IntegrationComponentLock {
  assertSafeId(options.id);
  const transactionId = z.uuid().parse(options.transactionId ?? randomUUID());
  mkdirSync(customDir(options.rootDir), { recursive: true });
  const root = new AnchoredDirectory(customDir(options.rootDir));
  let locks: AnchoredDirectory | undefined, directory: AnchoredDirectory | undefined;
  try {
    locks = root.directory(".installation-locks", true, true);
    try {
      mkdirSync(locks.name(options.id), { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw Error("Integration component is busy; reconcile its original transaction");
      throw error;
    }
    fsyncSync(locks.fd);
    directory = locks.directory(options.id, false, true);
    directory.write("owner.json", JSON.stringify({ version: 1, transactionId }), true);
    const lock = Object.freeze({}) as IntegrationComponentLock;
    componentLocks.set(lock, {
      rootDir: options.rootDir,
      id: options.id,
      transactionId,
      identity: { dev: String(directory.stat.dev), ino: String(directory.stat.ino) },
    });
    return lock;
  } finally {
    directory?.close();
    locks?.close();
    root.close();
  }
}

export function releaseIntegrationComponentLock(lock: IntegrationComponentLock): void {
  const state = componentLocks.get(lock);
  if (!state) throw Error("Unverified integration component lock");
  const opened = componentLockDirectory(state);
  try {
    opened.directory.removeFile("owner.json");
    opened.directory.close();
    opened.locks.removeDirectory(state.id, state.identity);
    componentLocks.delete(lock);
  } finally {
    opened.directory.close();
    opened.locks.close();
    opened.root.close();
  }
}

function restoreComponentLock(state: ComponentLockState): IntegrationComponentLock {
  const opened = componentLockDirectory(state);
  opened.directory.close();
  opened.locks.close();
  opened.root.close();
  const lock = Object.freeze({}) as IntegrationComponentLock;
  componentLocks.set(lock, state);
  return lock;
}

/** Server-local receipt; HTTP callers cannot choose lock identities or paths. */
export function describeIntegrationComponentLock(
  lock: IntegrationComponentLock,
): ComponentLockState {
  const state = componentLocks.get(lock);
  if (!state) throw Error("Unverified integration component lock");
  const opened = componentLockDirectory(state);
  opened.directory.close();
  opened.locks.close();
  opened.root.close();
  return structuredClone(state);
}

export function restoreIntegrationComponentLock(
  state: ComponentLockState,
): IntegrationComponentLock {
  return restoreComponentLock(state);
}

export function inspectOptionalLockedIntegrationComponent(
  lock: IntegrationComponentLock,
  signal: AbortSignal,
) {
  const state = describeIntegrationComponentLock(lock);
  try {
    lstatSync(resolveInstallTarget(state.rootDir, state.id));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return inspectLockedIntegrationComponent(lock, signal);
}

export function inspectLockedIntegrationComponent(
  lock: IntegrationComponentLock,
  signal: AbortSignal,
): { contentDigest: string; version: string; identity: { dev: string; ino: string } } {
  const state = describeIntegrationComponentLock(lock);
  const fingerprint = currentIntegrationFingerprint(state.rootDir, state.id, signal);
  if (!fingerprint) throw Error("Integration directory is missing");
  const manifest = validateIntegrationContents(
    resolveInstallTarget(state.rootDir, state.id),
    state.rootDir,
  );
  if (manifest.id !== state.id) throw Error("Integration directory and manifest identity differ");
  describeIntegrationComponentLock(lock);
  return { ...fingerprint, version: String(manifest.version) };
}

export function inspectDeclarativeIntegrationDirectory(
  directory: string,
  rootDir: string,
  signal: AbortSignal,
) {
  const stat = lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("Unsafe integration directory");
  const manifest = validateIntegrationContents(directory, rootDir),
    value = fingerprintPreparedDirectory(directory, signal, false),
    after = lstatSync(directory, { bigint: true });
  if (stat.dev !== after.dev || stat.ino !== after.ino)
    throw Error("Integration directory changed");
  return {
    ...value,
    id: String(manifest.id),
    version: String(manifest.version),
    identity: { dev: String(stat.dev), ino: String(stat.ino) },
  };
}

/** Finish only the original terminal lock; a later writer is never released. */
export function finishIntegrationComponentLock(state: ComponentLockState): void {
  const root = new AnchoredDirectory(customDir(state.rootDir));
  let locks: AnchoredDirectory | undefined, directory: AnchoredDirectory | undefined;
  try {
    locks = root.directory(".installation-locks", false, true);
    try {
      directory = locks.directory(state.id, false, true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (
      String(directory.stat.dev) !== state.identity.dev ||
      String(directory.stat.ino) !== state.identity.ino
    )
      return;
    if (directory.listBounded(2).length === 0) {
      directory.close();
      locks.removeDirectory(state.id, state.identity);
      return;
    }
  } finally {
    directory?.close();
    locks?.close();
    root.close();
  }
  releaseIntegrationComponentLock(restoreComponentLock(state));
}

export function inspectInstalledIntegrationFingerprint(options: {
  rootDir: string;
  id: string;
  signal: AbortSignal;
}): { contentDigest: string; identity: { dev: string; ino: string } } | null {
  const lock = acquireIntegrationComponentLock(options);
  try {
    return currentIntegrationFingerprint(options.rootDir, options.id, options.signal);
  } finally {
    releaseIntegrationComponentLock(lock);
  }
}

export interface RemoveOptions {
  rootDir: string;
  id: string;
}

export interface IntegrationRollbackBackup {
  id: string;
  backupDirectory: string;
}

function validateIntegrationRollbackBackup(
  rootDir: string,
  backup: IntegrationRollbackBackup,
): { target: string; backupDirectory: string } {
  const target = resolveInstallTarget(rootDir, backup.id);
  const parent = resolve(customDir(rootDir));
  const backupDirectory = resolve(backup.backupDirectory);
  const expectedPrefix = `.rollback-integration-${backup.id}-`;
  if (
    dirname(backupDirectory) !== parent ||
    !basename(backupDirectory).startsWith(expectedPrefix) ||
    !/^[a-f0-9]{12}$/.test(basename(backupDirectory).slice(expectedPrefix.length))
  ) {
    throw new Error("Invalid integration rollback backup path");
  }
  return { target, backupDirectory };
}

export function backupInstalledIntegration(
  rootDir: string,
  id: string,
): IntegrationRollbackBackup | null {
  const lock = acquireIntegrationComponentLock({ rootDir, id });
  try {
    return backupInstalledIntegrationUnlocked(rootDir, id);
  } finally {
    releaseIntegrationComponentLock(lock);
  }
}

export function restoreInstalledIntegration(
  rootDir: string,
  backup: IntegrationRollbackBackup,
): void {
  const lock = acquireIntegrationComponentLock({ rootDir, id: backup.id });
  try {
    restoreInstalledIntegrationUnlocked(rootDir, backup);
  } finally {
    releaseIntegrationComponentLock(lock);
  }
}

/** Copy an installed artifact aside while leaving the active files available. */
function backupInstalledIntegrationUnlocked(
  rootDir: string,
  id: string,
): IntegrationRollbackBackup | null {
  const target = resolveInstallTarget(rootDir, id);
  if (!existsSync(target)) return null;
  const backup: IntegrationRollbackBackup = {
    id,
    backupDirectory: join(
      customDir(rootDir),
      `.rollback-integration-${id}-${randomBytes(6).toString("hex")}`,
    ),
  };
  const validated = validateIntegrationRollbackBackup(rootDir, backup);
  cpSync(target, validated.backupDirectory, { recursive: true, errorOnExist: true, force: false });
  return backup;
}

/** Restore the exact artifact snapshot after a failed multi-component update. */
function restoreInstalledIntegrationUnlocked(
  rootDir: string,
  backup: IntegrationRollbackBackup,
): void {
  const { target, backupDirectory } = validateIntegrationRollbackBackup(rootDir, backup);
  if (!existsSync(backupDirectory)) throw new Error("Integration rollback backup is missing");
  const restoreStage = createStagePath(rootDir, `restore-${backup.id}`);
  try {
    cpSync(backupDirectory, restoreStage, { recursive: true, errorOnExist: true, force: false });
    if (existsSync(target))
      throw Error(
        "Historical integration rollback lacks a publication ownership receipt; preserve the current integration and reconcile the original journal",
      );
    applyInstalledModes(restoreStage);
    renameSync(restoreStage, target);
  } catch (error) {
    rmSync(restoreStage, { recursive: true, force: true });
    throw error;
  }
  discardInstalledIntegrationBackup(rootDir, backup);
}

export function discardInstalledIntegrationBackup(
  rootDir: string,
  backup: IntegrationRollbackBackup,
): void {
  const { backupDirectory } = validateIntegrationRollbackBackup(rootDir, backup);
  rmSync(backupDirectory, { recursive: true, force: true });
}

function removeIntegrationUnlocked(opts: RemoveOptions): { directory: string } {
  const target = resolveInstallTarget(opts.rootDir, opts.id);
  if (!existsSync(target)) {
    throw new Error(
      `Community integration '${opts.id}' is not installed (${target} does not exist)`,
    );
  }
  rmSync(target, { recursive: true, force: true });
  return { directory: target };
}

export function removeIntegration(opts: RemoveOptions): { directory: string } {
  const lock = acquireIntegrationComponentLock({ rootDir: opts.rootDir, id: opts.id });
  try {
    return removeIntegrationUnlocked(opts);
  } finally {
    releaseIntegrationComponentLock(lock);
  }
}
