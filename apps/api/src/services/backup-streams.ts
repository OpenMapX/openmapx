/**
 * A backup's portable file, served by the operations agent. The API has no
 * access to the backup directory: `backup.export.open` checks the backup,
 * claims it for reading and returns a stream id and capability; the bytes are
 * then read once from the agent's stream route.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { type BackupExportManifest, withBackupStream } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { BACKUP_RECIPIENT_GUIDANCE, backupExportEncryption } from "./backup-export";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "./ops-client";

export interface OpenedBackupStream {
  contentLength: number;
  encrypted: true;
  recipients: string[];
  manifestSha256: string;
  manifest: BackupExportManifest;
  /**
   * Reads the stream once. The agent's claim ends when `use` settles or the
   * signal aborts; a stream that is never read ends after the agent's unread
   * lifetime.
   */
  read<T>(use: (body: ReadableStream<Uint8Array>) => Promise<T>, signal: AbortSignal): Promise<T>;
}

const UNAVAILABLE = "Ops agent configuration is unavailable";

/** The agent's address and token, read before anything is opened so a failure claims nothing. */
async function agentEndpoint(): Promise<{ baseUrl: string; apiToken: string }> {
  const baseUrl = process.env.OPS_AGENT_URL?.trim();
  const tokenFile = process.env.OPS_AGENT_TOKEN_FILE?.trim();
  if (!baseUrl || !tokenFile || !isAbsolute(tokenFile)) throw new Error(UNAVAILABLE);
  let apiToken: string;
  try {
    apiToken = (await readFile(tokenFile, "utf8")).trim();
  } catch {
    throw new Error(UNAVAILABLE);
  }
  if (!apiToken || apiToken.length > 4096 || /[\r\n]/u.test(apiToken)) throw new Error(UNAVAILABLE);
  return { baseUrl, apiToken };
}

/**
 * Opens one backup's stream. Agent refusals arrive as `ApiOpsError`; the
 * capability stays in this closure and is never part of the returned value.
 */
export async function openBackupStream(
  name: string,
  signal: AbortSignal,
): Promise<OpenedBackupStream> {
  const endpoint = await agentEndpoint();
  const opened = await executeAndWait(
    createApiOpsClient(),
    { kind: "backup.export.open", backupId: name },
    createDurableOpsKey("backup.export.open", randomUUID()),
    { signal },
  );
  // Reject older or inconsistent descriptors before a caller can audit or consume them.
  if (
    opened.encrypted !== true ||
    opened.contentLength < services.minimumEncryptedPortableLength(opened.manifest.scope) ||
    backupExportEncryption(opened.recipients) !== "on"
  )
    throw new Error(
      `The agent did not provide an encrypted backup with usable recipients. ${BACKUP_RECIPIENT_GUIDANCE}`,
    );
  const { streamId, capability } = opened;
  return {
    contentLength: opened.contentLength,
    encrypted: opened.encrypted,
    recipients: [...opened.recipients],
    manifestSha256: opened.manifestSha256,
    manifest: opened.manifest,
    read: (use, readSignal) =>
      withBackupStream({ ...endpoint, streamId, capability, signal: readSignal }, use),
  };
}
