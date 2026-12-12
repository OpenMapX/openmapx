import { createHash, type Hash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  createWriteStream,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { services as coreServices } from "@openmapx/core/server";
import type { Command } from "commander";
import kleur from "kleur";
import { assertValidBackupName, resolveBackupDir } from "../lib/backup-common";
import { log } from "../lib/output";
import { repoPaths, resolveInvocationPath } from "../lib/paths";

export class BackupExportInterruptedError extends Error {
  constructor() {
    super("The export was interrupted; nothing was written");
    this.name = "BackupExportInterruptedError";
  }
}

export interface ExportBackupResult {
  out: string;
  bytes: number;
  encrypted: boolean;
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function fsyncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes a backup's portable file, the bytes a download serves: encrypted to
 * the applied recipients when there are any. It holds the store lock for the
 * whole write, so a scheduled backup waits for it. The file appears under its
 * name only when complete, with mode 0600; an existing file is never replaced.
 */
export async function exportBackup(input: {
  name: string;
  out: string;
  signal?: AbortSignal;
}): Promise<ExportBackupResult> {
  assertValidBackupName(input.name);
  const out = resolveInvocationPath(input.out);
  if (exists(out)) throw new Error(`${out} already exists; choose another --out`);
  const infraDir = repoPaths().infraDir;
  mkdirSync(join(infraDir, "backups"), { recursive: true, mode: 0o700 });
  try {
    // The signal also ends the wait for the store lock, so Ctrl-C stops an
    // export that is queued behind a running backup.
    return await coreServices.withBackupStoreLock(
      infraDir,
      () => writePortableFile(infraDir, out, input),
      input.signal,
    );
  } catch (error) {
    if (input.signal?.aborted && !(error instanceof BackupExportInterruptedError))
      throw new BackupExportInterruptedError();
    throw error;
  }
}

async function writePortableFile(
  infraDir: string,
  out: string,
  input: { name: string; signal?: AbortSignal },
): Promise<ExportBackupResult> {
  const source = coreServices.openPortableSource(resolveBackupDir(undefined, input.name));
  if (source.manifest.name !== input.name)
    throw new Error(`Backup ${input.name} names another backup in its manifest`);
  // A configuration that cannot be read refuses the export: it may name
  // recipients, and the file is never written in plain text in their place.
  const recipients = [...(coreServices.readAppliedPlatformValues(infraDir).backupRecipients ?? [])];
  const abort = new AbortController();
  const forward = () => abort.abort(input.signal?.reason);
  input.signal?.addEventListener("abort", forward, { once: true });
  if (input.signal?.aborted) forward();
  const partial = `${out}.partial-${randomBytes(8).toString("hex")}`;
  try {
    const plain = coreServices.portableStream(source, abort.signal);
    const body =
      recipients.length > 0 ? await coreServices.encryptStream(plain, recipients) : plain;
    const expected =
      recipients.length > 0
        ? (body as coreServices.SizedStream).size(coreServices.portableLength(source))
        : coreServices.portableLength(source);
    const file = createWriteStream(partial, { flags: "wx", mode: 0o600 });
    await pipeline(
      Readable.fromWeb(body as NodeReadableStream<Uint8Array>, { signal: abort.signal }),
      file,
      { signal: abort.signal },
    );
    chmodSync(partial, 0o600);
    fsyncPath(partial);
    const written = lstatSync(partial).size;
    if (written !== expected)
      throw new Error(`The export wrote ${written} bytes instead of ${expected}`);
    if (exists(out)) throw new Error(`${out} already exists; choose another --out`);
    renameSync(partial, out);
    try {
      fsyncPath(dirname(out));
    } catch {
      // Some filesystems cannot sync a directory; the file itself is synced.
    }
    return { out, bytes: written, encrypted: recipients.length > 0 };
  } catch (error) {
    rmSync(partial, { force: true });
    if (abort.signal.aborted && abort.signal.reason instanceof BackupExportInterruptedError)
      throw abort.signal.reason;
    throw error;
  } finally {
    input.signal?.removeEventListener("abort", forward);
  }
}

export class BackupImportInterruptedError extends Error {
  constructor() {
    super("The import was interrupted; nothing was imported");
    this.name = "BackupImportInterruptedError";
  }
}

export interface ImportBackupResult {
  name: string;
  createdAt: string;
  release: string | null;
  /** SHA-256 of the file's bytes as they were read, encrypted or not. */
  fileSha256: string;
  sidecarVerified: boolean;
}

export const ENCRYPTED_WITHOUT_IDENTITY_MESSAGE =
  "This file is encrypted; pass --identity <age identity file>";
// The age v1 header line, `age-encryption.org/v1\n`.
const AGE_HEADER_LENGTH = 22;
const IDENTITY_MAX_BYTES = 64 * 1024;
const IMPORT_READ_CHUNK = 1024 * 1024;
// Without an applied platform configuration, as on a fresh host before its
// restore, only the ceiling stamped in the backup's own manifest decides.
const FRESH_HOST_RETENTION_DAYS = 36_500;

/** Opens a regular file to read; a FIFO or device is refused without blocking on it. */
async function openRegularFile(path: string): Promise<FileHandle> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(`${path} does not exist`);
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** The identity file's text, read once and kept only for this import. */
async function readIdentityFile(path: string): Promise<string> {
  const handle = await openRegularFile(path);
  try {
    const buffer = Buffer.alloc(IDENTITY_MAX_BYTES + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > IDENTITY_MAX_BYTES)
        throw new Error(`The identity file ${path} is larger than ${IDENTITY_MAX_BYTES} bytes`);
    }
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    await handle.close();
  }
}

/** The file's bytes from its start, hashed as they are read, failing once `signal` aborts. */
function hashedFileStream(
  handle: FileHandle,
  hash: Hash,
  signal: AbortSignal | undefined,
): { stream: ReadableStream<Uint8Array>; read: () => number } {
  let position = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (signal?.aborted) {
        controller.error(signal.reason ?? new BackupImportInterruptedError());
        return;
      }
      const buffer = Buffer.allocUnsafe(IMPORT_READ_CHUNK);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) {
        controller.close();
        return;
      }
      const chunk = buffer.subarray(0, bytesRead);
      position += bytesRead;
      hash.update(chunk);
      controller.enqueue(chunk);
    },
  });
  return { stream, read: () => position };
}

/**
 * `input`, failing at its next read once `signal` aborts. The extraction reads
 * through it, so an abort stops it even when the decrypter has already read
 * the whole file and only its plaintext is still being written.
 */
function stopOnAbort(
  input: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
): ReadableStream<Uint8Array> {
  if (!signal) return input;
  const reader = input.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (signal.aborted) {
        controller.error(signal.reason ?? new BackupImportInterruptedError());
        await reader.cancel(signal.reason).catch(() => undefined);
        return;
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/**
 * The retention an import applies: the applied platform configuration's when
 * a generation applies one, otherwise none beyond the backup's own ceiling.
 */
function importRetentionDays(infraDir: string): number {
  if (coreServices.readAppliedPlatformConfiguration(infraDir) === undefined)
    return FRESH_HOST_RETENTION_DAYS;
  return coreServices.readAppliedPlatformValues(infraDir).backupRetentionDays;
}

export const SIDECAR_MISMATCH_MESSAGE = "This file does not match its sidecar";
// A version 1 sidecar holds at most eight 4,096-character recipients and 32
// labels; anything far larger is not one.
const SIDECAR_MAX_BYTES = 256 * 1024;

interface SidecarDigests {
  sha256: string;
  manifestSha256: string;
}

/**
 * The digests the sidecar lying beside the file records, as a copy's download
 * leaves it: the file's name without `.age`, plus `.json`. Null when there is
 * no such file. Only digests are compared, so a downloaded pair keeps its check when
 * the operator renames it; it is not bound to a target object name.
 */
async function readSidecarBeside(file: string): Promise<SidecarDigests | null> {
  const path = `${file.replace(/\.age$/, "")}.json`;
  let handle: FileHandle;
  try {
    if (!exists(path)) return null;
    handle = await openRegularFile(path);
  } catch (cause) {
    throw new Error(`Cannot open backup sidecar ${path}; check its type and permissions`, {
      cause,
    });
  }
  try {
    const buffer = Buffer.alloc(SIDECAR_MAX_BYTES + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > SIDECAR_MAX_BYTES) throw new Error("Oversized sidecar");
    }
    const parsed = coreServices.parseBackupSidecar(
      JSON.parse(buffer.subarray(0, length).toString("utf8")),
    );
    if (!parsed.ok) throw new Error(parsed.reason);
    return { sha256: parsed.sidecar.payload.sha256, manifestSha256: parsed.sidecar.manifestSha256 };
  } catch (cause) {
    throw new Error(
      `Cannot read backup sidecar ${path}; expected valid version 1 JSON of at most ${SIDECAR_MAX_BYTES} bytes`,
      { cause },
    );
  } finally {
    await handle.close();
  }
}

function removeImportLeftovers(backupsRoot: string): void {
  for (const entry of readdirSync(backupsRoot))
    if (coreServices.isBackupImportEntry(entry))
      rmSync(join(backupsRoot, entry), { recursive: true, force: true });
}

/**
 * Adds a portable backup file to the store: decrypted with the identity when
 * it is encrypted, extracted into a private `.import-<random>` directory with
 * every member checked against the manifest, and renamed to the backup's name
 * only when it is complete, not expired and not already in the store. The
 * store lock is held throughout, and earlier import leftovers are removed
 * under it. When a sidecar lies beside the file, it must be readable and
 * the file's SHA-256 and its manifest's must match the sidecar's. On any
 * refusal the store is left as it was.
 */
export async function importBackup(input: {
  infraDir: string;
  file: string;
  identityFile?: string;
  now?: Date;
  retentionDays?: number;
  signal?: AbortSignal;
}): Promise<ImportBackupResult> {
  const file = resolveInvocationPath(input.file);
  const identityFile =
    input.identityFile === undefined ? undefined : resolveInvocationPath(input.identityFile);
  const handle = await openRegularFile(file);
  try {
    const head = Buffer.alloc(AGE_HEADER_LENGTH);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const encrypted = coreServices.isAgeEncrypted(head.subarray(0, bytesRead));
    if (!encrypted && identityFile !== undefined)
      throw new Error("This backup is plaintext but --identity requires an encrypted file");
    if (encrypted && identityFile === undefined)
      throw new Error(ENCRYPTED_WITHOUT_IDENTITY_MESSAGE);
    const identity =
      encrypted && identityFile !== undefined ? await readIdentityFile(identityFile) : undefined;
    const retentionDays = input.retentionDays ?? importRetentionDays(input.infraDir);
    const sidecar = await readSidecarBeside(file);
    const size = (await handle.stat()).size;
    mkdirSync(join(input.infraDir, "backups"), { recursive: true, mode: 0o700 });
    return await coreServices.withBackupStoreLock(
      input.infraDir,
      () =>
        extractIntoStore(input.infraDir, handle, size, {
          identity,
          sidecar,
          retentionDays,
          now: input.now ?? new Date(),
          signal: input.signal,
        }),
      input.signal,
    );
  } catch (error) {
    if (input.signal?.aborted) throw new BackupImportInterruptedError();
    throw error;
  } finally {
    await handle.close();
  }
}

async function extractIntoStore(
  infraDir: string,
  handle: FileHandle,
  size: number,
  options: {
    identity: string | undefined;
    sidecar: SidecarDigests | null;
    retentionDays: number;
    now: Date;
    signal: AbortSignal | undefined;
  },
): Promise<ImportBackupResult> {
  const backupsRoot = join(infraDir, "backups");
  removeImportLeftovers(backupsRoot);
  coreServices.assertBackupStoreHasRoom(infraDir);
  const hash = createHash("sha256");
  const source = hashedFileStream(handle, hash, options.signal);
  const plain =
    options.identity === undefined
      ? source.stream
      : await coreServices.decryptStream(source.stream, options.identity);
  const staging = join(backupsRoot, `.import-${randomBytes(8).toString("hex")}`);
  // Removes the staging directory itself when any member is refused.
  const { manifest, manifestSha256 } = await coreServices.extractPortable(
    stopOnAbort(plain, options.signal),
    staging,
  );
  let fileSha256: string;
  try {
    if (source.read() !== size)
      throw new Error("The file changed while it was read; nothing was imported");
    fileSha256 = hash.digest("hex");
    if (
      options.sidecar !== null &&
      (options.sidecar.sha256 !== fileSha256 || options.sidecar.manifestSha256 !== manifestSha256)
    )
      throw new Error(SIDECAR_MISMATCH_MESSAGE);
    const problem = coreServices.finishedInstanceProblem(manifest);
    if (problem) throw new Error(problem);
    if (manifest.scope === "instance" && manifest.instanceId) {
      const kit = await coreServices
        .readRecoveryKit(join(staging, coreServices.RECOVERY_KIT_FILE))
        .catch((cause) => {
          throw new Error("Cannot verify the recovery kit instance id", { cause });
        });
      if (kit.instanceId !== manifest.instanceId)
        throw new Error("The recovery kit and manifest identify different instances");
    }
    assertValidBackupName(manifest.name);
    const expiresAt = coreServices.backupRetentionExpiry(
      manifest.createdAt,
      options.retentionDays,
      manifest.expiresAt,
    );
    if (Date.parse(expiresAt) < options.now.getTime())
      throw new Error(`This backup expired on ${expiresAt} and cannot be imported`);
    const target = join(backupsRoot, manifest.name);
    if (exists(target))
      throw new Error(
        `A backup named ${manifest.name} already exists; delete it before importing this file`,
      );
    renameSync(staging, target);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  try {
    fsyncPath(backupsRoot);
  } catch {
    // Some filesystems cannot sync a directory; every file was synced.
  }
  return {
    name: manifest.name,
    createdAt: manifest.createdAt,
    release: manifest.release?.release ?? null,
    fileSha256,
    sidecarVerified: options.sidecar !== null,
  };
}

export function registerBackupTransferCommands(backup: Command): void {
  backup
    .command("export <name>")
    .description(
      "Write a backup as one portable file, encrypted to the configured backup recipients",
    )
    .requiredOption("--out <file>", "File to write; it must not exist")
    .action(async (name: string, options: { out: string }) => {
      const interrupt = new AbortController();
      const onSignal = () => interrupt.abort(new BackupExportInterruptedError());
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      let result: ExportBackupResult;
      try {
        result = await exportBackup({ name, out: options.out, signal: interrupt.signal });
      } catch (error) {
        log.err((error as Error).message);
        process.exit(error instanceof BackupExportInterruptedError ? 130 : 1);
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      log.ok(`Wrote ${kleur.bold(result.out)} (${result.bytes} bytes)`);
      if (!result.encrypted)
        log.warn(
          "The file is not encrypted: whoever holds it can read the instance's data and its keys. Set backup recipients in the platform configuration to encrypt exports.",
        );
    });

  backup
    .command("import <file>")
    .description(
      "Add a portable backup file to this host's backups, decrypting it with an age identity when it is encrypted",
    )
    .option("--identity <file>", "age identity file that opens an encrypted backup file")
    .action(async (file: string, options: { identity?: string }) => {
      const interrupt = new AbortController();
      const onSignal = () => interrupt.abort(new BackupImportInterruptedError());
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      let result: ImportBackupResult;
      try {
        result = await importBackup({
          infraDir: repoPaths().infraDir,
          file,
          ...(options.identity === undefined ? {} : { identityFile: options.identity }),
          signal: interrupt.signal,
        });
      } catch (error) {
        log.err((error as Error).message);
        process.exit(error instanceof BackupImportInterruptedError ? 130 : 1);
      } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      log.info(
        result.sidecarVerified
          ? "Sidecar verified against the file and manifest"
          : "No sidecar found. Pair validation skipped.",
      );
      log.ok(
        `Imported ${kleur.bold(result.name)}, created ${result.createdAt}, release ${result.release ?? "not recorded"}`,
      );
    });
}
