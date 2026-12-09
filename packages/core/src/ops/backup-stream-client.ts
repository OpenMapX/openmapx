/** Server-only: the API reads one backup stream the agent opened with `backup.export.open`. */
import { Readable } from "node:stream";
import { request } from "undici";
import z from "zod/v4";

/**
 * How long the body may stay silent. A consumer that uploads one buffered
 * part at a time reads nothing while a part of up to 64 MiB goes out over a
 * slow uplink; the agent's socket idle timeout is as long.
 */
export const BACKUP_STREAM_BODY_TIMEOUT_MS = 60 * 60_000;
const HEADERS_TIMEOUT_MS = 30_000;

export class BackupStreamTransportError extends Error {
  constructor(readonly status: number) {
    super(`The backup stream could not be read (status ${status})`);
    this.name = "BackupStreamTransportError";
  }
}

/**
 * Opens the stream once and hands its body to `use`; the connection is closed
 * when `use` settles, whether or not it read the whole body. A caller's abort
 * ends the request and the body.
 */
export async function withBackupStream<T>(
  input: {
    baseUrl: string;
    apiToken: string;
    streamId: string;
    capability: string;
    signal?: AbortSignal;
  },
  use: (body: ReadableStream<Uint8Array>) => Promise<T>,
): Promise<T> {
  const streamId = z.uuid().parse(input.streamId);
  input.signal?.throwIfAborted();
  const response = await request(
    `${input.baseUrl.replace(/\/+$/, "")}/v1/backup-streams/${streamId}`,
    {
      method: "GET",
      headers: {
        authorization: `Bearer ${input.apiToken}`,
        "x-openmapx-backup-capability": input.capability,
      },
      headersTimeout: HEADERS_TIMEOUT_MS,
      bodyTimeout: BACKUP_STREAM_BODY_TIMEOUT_MS,
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
  const contentType = String(response.headers["content-type"] ?? "").split(";")[0];
  if (response.statusCode !== 200 || contentType !== "application/octet-stream") {
    response.body.destroy();
    throw new BackupStreamTransportError(response.statusCode);
  }
  try {
    return await use(Readable.toWeb(response.body) as ReadableStream<Uint8Array>);
  } finally {
    if (!response.body.destroyed) response.body.destroy();
  }
}
