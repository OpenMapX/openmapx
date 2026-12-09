/**
 * Backup streams the agent opened with `backup.export.open`: each serves one
 * backup's portable file, encrypted when recipients are configured, to one
 * reader. A stream holds a read claim on its backup from the open until its
 * reader's socket closes, or until the unread lifetime passes with no reader.
 */
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { issueBackupStreamCapability, type OpsResultFor } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import {
  BACKUP_STREAM_UNREAD_TTL_MS,
  type BackupClaimCancelReason,
  type BackupClaims,
} from "../backup-claims";

type BackupExportOpened = OpsResultFor<"backup.export.open">;

interface OpenStream {
  backupId: string;
  infraDir: string;
  manifest: coreServices.BackupManifest;
  body: ReadableStream<Uint8Array>;
  contentLength: number;
  abort: AbortController;
  release(): void;
  timer: ReturnType<typeof setTimeout>;
  reading: boolean;
  digestFailed: boolean;
}

/** One stream handed to its reader. */
export interface BackupStreamRead {
  contentLength: number;
  /** Writes the whole file to the response, or destroys the response when the file cannot be served. */
  pipeTo(response: ServerResponse): Promise<void>;
}

/** Passes the plain stream on, noting a component that failed its digest. */
function watchDigest(
  plain: ReadableStream<Uint8Array>,
  failed: () => void,
): ReadableStream<Uint8Array> {
  const reader = plain.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch (error) {
          if (error instanceof coreServices.PortableDigestError) failed();
          throw error;
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

export class BackupStreams {
  readonly claims: BackupClaims;
  readonly #apiToken: string;
  readonly #now: () => number;
  readonly #open = new Map<string, OpenStream>();

  readonly #encrypt: typeof coreServices.encryptStream;

  constructor(options: {
    apiToken: string;
    claims: BackupClaims;
    now?: () => number;
    /** The age encryption; a test may hold it to observe an open in progress. */
    encrypt?: typeof coreServices.encryptStream;
  }) {
    this.#apiToken = options.apiToken;
    this.claims = options.claims;
    this.#now = options.now ?? Date.now;
    this.#encrypt = options.encrypt ?? coreServices.encryptStream;
  }

  /** Streams opened and not yet ended, read or unread. */
  get size(): number {
    return this.#open.size;
  }

  /**
   * Opens the backup in the instance's store for one read. Nothing of a
   * component is read here: the open checks that each member file exists
   * with its recorded size, and the bytes are read and hashed as the reader
   * pulls them. The claim is taken before anything is read, so a delete
   * that checks for readers while an open is in progress sees it; an open
   * that fails or is cancelled before it returns releases it.
   */
  async open(rootDir: string, backupId: string): Promise<BackupExportOpened> {
    const streamId = randomUUID();
    const abort = new AbortController();
    let opened = false;
    let cancelled: BackupClaimCancelReason | undefined;
    const claim = this.claims.claim(backupId, "export", (reason) => {
      if (opened) this.#cancel(streamId, reason);
      else {
        cancelled = reason;
        abort.abort(new Error(`Backup stream ended for ${reason}`));
      }
    });
    try {
      const result = await this.#openClaimed(rootDir, backupId, streamId, abort, claim.release);
      if (cancelled) throw new Error(`Backup stream ended for ${cancelled}`);
      opened = true;
      return result;
    } catch (error) {
      this.#end(streamId);
      claim.release();
      abort.abort(error);
      throw error;
    }
  }

  async #openClaimed(
    rootDir: string,
    backupId: string,
    streamId: string,
    abort: AbortController,
    release: () => void,
  ): Promise<BackupExportOpened> {
    const infraDir = join(rootDir, "infra", "docker");
    const source = coreServices.openPortableSource(join(infraDir, "backups", backupId));
    if (source.manifest.name !== backupId) throw new Error("Backup authority rejected");
    for (const member of source.members) {
      let stats: ReturnType<typeof lstatSync>;
      try {
        stats = lstatSync(join(source.directory, member.file));
      } catch {
        throw new Error(`Backup ${backupId} is missing ${member.file}`);
      }
      if (!stats.isFile() || stats.size !== member.sizeBytes)
        throw new Error(`Backup ${backupId} has a changed ${member.file}`);
    }
    // A configuration this agent cannot read refuses the export: it may name
    // recipients, and a backup is never served in plain text in their place.
    const recipients = [
      ...(coreServices.readAppliedPlatformValues(infraDir).backupRecipients ?? []),
    ];
    let entry: OpenStream | undefined;
    const plain = watchDigest(coreServices.portableStream(source, abort.signal), () => {
      if (entry) entry.digestFailed = true;
    });
    const plainLength = coreServices.portableLength(source);
    let body: ReadableStream<Uint8Array>;
    let contentLength: number;
    if (recipients.length > 0) {
      const encrypted = await this.#encrypt(plain, recipients);
      body = encrypted;
      contentLength = encrypted.size(plainLength);
    } else {
      body = plain;
      contentLength = plainLength;
    }
    const issuedAt = this.#now();
    const capability = issueBackupStreamCapability(this.#apiToken, {
      version: 1,
      streamId,
      backupId,
      issuedAt,
      expiresAt: issuedAt + BACKUP_STREAM_UNREAD_TTL_MS,
    });
    abort.signal.throwIfAborted();
    const timer = setTimeout(() => {
      if (entry && !entry.reading) this.#end(streamId);
    }, BACKUP_STREAM_UNREAD_TTL_MS);
    timer.unref?.();
    entry = {
      backupId,
      infraDir,
      manifest: source.manifest,
      body,
      contentLength,
      abort,
      release,
      timer,
      reading: false,
      digestFailed: false,
    };
    this.#open.set(streamId, entry);
    const { manifest } = source;
    return {
      streamId,
      capability,
      contentLength,
      encrypted: recipients.length > 0,
      recipients,
      manifestSha256: source.manifestSha256,
      manifest: {
        name: manifest.name,
        createdAt: manifest.createdAt,
        expiresAt: manifest.expiresAt,
        scope: manifest.scope,
        labels: { ...manifest.labels },
        release: manifest.release && {
          release: manifest.release.release,
          manifestDigest: manifest.release.manifestDigest,
          ociDigest: manifest.release.ociDigest,
        },
      },
    };
  }

  /** Takes the stream for its one read; null when it was read, ended or never opened. */
  take(streamId: string): BackupStreamRead | null {
    const entry = this.#open.get(streamId);
    if (!entry || entry.reading) return null;
    entry.reading = true;
    clearTimeout(entry.timer);
    return {
      contentLength: entry.contentLength,
      pipeTo: (response) => this.#pipe(streamId, entry, response),
    };
  }

  async #pipe(streamId: string, entry: OpenStream, response: ServerResponse): Promise<void> {
    const closed = () => this.#end(streamId);
    response.once("close", closed);
    try {
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(entry.contentLength),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      await pipeline(Readable.fromWeb(entry.body as NodeReadableStream<Uint8Array>), response, {
        signal: entry.abort.signal,
      });
    } catch {
      // The reader sees a short body; whatever it holds is not the backup.
      response.destroy();
      if (entry.digestFailed) await this.#recordFailedIntegrity(entry);
    } finally {
      this.#end(streamId);
    }
  }

  async #recordFailedIntegrity(entry: OpenStream): Promise<void> {
    try {
      await coreServices.updateBackupChecks(entry.infraDir, (record) => {
        const kept = coreServices.checksFor(record, entry.manifest);
        record.backups[entry.backupId] = {
          components: coreServices.componentDigests(entry.manifest),
          integrity: { at: new Date().toISOString(), ok: false },
          restoreTest: kept?.restoreTest ?? null,
        };
      });
    } catch {
      // A record that cannot be written leaves the last verdict; the next
      // integrity verification finds the same component.
    }
  }

  #cancel(streamId: string, reason: BackupClaimCancelReason): void {
    const entry = this.#open.get(streamId);
    if (!entry) return;
    entry.abort.abort(new Error(`Backup stream ended for ${reason}`));
    this.#end(streamId);
  }

  #end(streamId: string): void {
    const entry = this.#open.get(streamId);
    if (!entry) return;
    this.#open.delete(streamId);
    clearTimeout(entry.timer);
    entry.release();
    if (!entry.reading) void entry.body.cancel().catch(() => undefined);
  }
}
