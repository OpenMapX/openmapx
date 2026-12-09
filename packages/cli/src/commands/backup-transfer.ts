import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  createWriteStream,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
} from "node:fs";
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
}
