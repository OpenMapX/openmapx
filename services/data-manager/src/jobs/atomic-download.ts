import { existsSync, renameSync, statfsSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { execa } from "execa";
import { dataWorkerSignal, publishDataChange } from "./execution/worker-scope.js";

export interface CurlAtomicOptions {
  publication?: "data-output";
  signal?: AbortSignal;
  /** False downloads the file even when the server holds no newer one. Default true. */
  onlyIfNewer?: boolean;
  /**
   * Invoked roughly every second with the current byte count of the in-flight
   * temp file and (when available from a HEAD request) the total expected
   * bytes. Used to stream progress back to the client.
   */
  onProgress?: (bytesDownloaded: number, totalBytes?: number) => void;
  /** Refuse or stop a download that would leave less free space than this many bytes. */
  reserveBytes?: number;
  /** Validate the completed sibling temp file before it can replace the target. */
  beforePublish?: (tempPath: string) => Promise<void>;
  /**
   * Optional narrow critical section around the final rename. The callback
   * must invoke `publish` exactly once before resolving.
   */
  withPublishLock?: (publish: () => void) => Promise<void>;
}

export interface CurlAtomicResult {
  published: boolean;
}

/**
 * Abort a transfer whose connection cannot be set up within 30 s, or whose
 * average speed stays below 1 KiB/s for 5 minutes (curl exit 28). No overall
 * --max-time: planet downloads legitimately take hours and the execution
 * deadline bounds total time.
 */
export const CURL_STALL_ARGS = [
  "--connect-timeout",
  "30",
  "--speed-limit",
  "1024",
  "--speed-time",
  "300",
] as const;

/** curl's exit code when a file is larger than `--max-filesize`. */
const CURL_FILE_TOO_LARGE = 63;

/** Room for the page of a redirect, or curl would not get to a file that has not changed. */
const REDIRECT_PAGE_BYTES = 1024 ** 2;

const gib = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

function freeBytes(directory: string): number {
  const { bavail, bsize } = statfsSync(directory);
  return bavail * bsize;
}

/**
 * Download `url` to `targetPath` atomically: streams to a sibling `.tmp.<rand>`
 * file, then renames into place on success. On failure (curl non-zero exit,
 * abort, etc.) the temp file is unlinked, so consumers never see a partial
 * download at the final path.
 *
 * The file keeps the server's `Last-Modified` as its own time. When `targetPath`
 * already exists that time is sent as `If-Modified-Since`, so upstream servers
 * (e.g. Geofabrik) can answer an unchanged file with 304. The time of the
 * download would not do: a version published while the previous one was still
 * downloading is older than that. On 304, the existing file is left in place and
 * we return early.
 */
export async function curlAtomicWithResult(
  url: string,
  targetPath: string,
  opts: CurlAtomicOptions = {},
): Promise<CurlAtomicResult> {
  opts = { ...opts, signal: dataWorkerSignal(opts.signal) };
  opts.signal?.throwIfAborted();
  const rand = Math.random().toString(36).slice(2, 10).padEnd(8, "0");
  const tmpPath = `${targetPath}.tmp.${rand}`;

  // Skip the download entirely if the upstream resource hasn't changed since
  // we last fetched it. `curl -R` gives the file the upstream time and
  // `curl -z <file>` sends it back as `If-Modified-Since`. On 304 curl exits 0
  // with no output.
  const condition = opts.onlyIfNewer !== false && existsSync(targetPath) ? ["-z", targetPath] : [];

  // Probe the total content length up-front so the CLI can render a real
  // percentage and a file that does not fit is not started. Best-effort;
  // failures are fine — the CLI will just show bytes-downloaded without a total.
  let totalBytes: number | undefined;
  let unchanged = false;
  if (opts.onProgress || opts.reserveBytes !== undefined) {
    try {
      const head = await execa("curl", ["-sIL", ...condition, url], {
        timeout: 15_000,
        cancelSignal: opts.signal,
      });
      // Every redirect prints its own headers first and can state a length. So
      // can a 304, although nothing is downloaded then.
      const answer = head.stdout
        .trim()
        .split(/\r?\n\r?\n/)
        .at(-1);
      unchanged = /^HTTP\/\S+ 304\b/.test(answer ?? "");
      const length =
        answer?.match(/^HTTP\/\S+ 200\b/) && answer.match(/^content-length:\s*(\d+)/im)?.[1];
      if (length) totalBytes = Number(length);
    } catch {
      // ignore — totalBytes stays undefined
    }
  }
  opts.signal?.throwIfAborted();
  const { reserveBytes } = opts;
  const limit: string[] = [];
  if (reserveBytes !== undefined) {
    const free = freeBytes(dirname(targetPath));
    const room = Math.floor(free - reserveBytes);
    if (!unchanged && room < (totalBytes || 1))
      throw new Error(
        `Insufficient disk for ${basename(targetPath)}: ${gib(free)} free, ${totalBytes === undefined ? "an unknown amount" : gib(totalBytes)} to download plus a reserve of ${gib(reserveBytes)}. Free space or increase storage before retrying.`,
      );
    limit.push("--max-filesize", String(unchanged ? Math.max(REDIRECT_PAGE_BYTES, room) : room));
  }

  const args = ["-fSLR", ...CURL_STALL_ARGS, ...limit, "-o", tmpPath, ...condition, url];

  // Inventory rejects group/world-writable data. Reserve the file before curl
  // writes it so even umask 002 is safe, while respecting stricter masks.
  if (opts.publication === "data-output") {
    writeFileSync(tmpPath, "", { flag: "wx", mode: 0o644 });
  }
  const child = execa("curl", args, {
    stdio: "inherit",
    cancelSignal: opts.signal,
    forceKillAfterDelay: 5000,
  });
  // curl stops at its limit. Others write to this disk too.
  let spaceError: Error | undefined;
  const checkSpace = (tooLarge = false): void => {
    const free = freeBytes(dirname(targetPath));
    if (reserveBytes !== undefined && (tooLarge || free < reserveBytes))
      spaceError = new Error(
        `Discarded the download of ${basename(targetPath)}: with ${gib(free)} free, it does not leave the reserve of ${gib(reserveBytes)}. Free space or increase storage before retrying.`,
      );
  };
  const poll =
    opts.onProgress || reserveBytes !== undefined
      ? setInterval(() => {
          try {
            const size = statSync(tmpPath).size;
            opts.onProgress?.(size, totalBytes);
            if (size > 0) checkSpace();
            if (spaceError) child.kill();
          } catch {
            // tmp file not created yet
          }
        }, 1000)
      : null;

  try {
    await child;
    opts.signal?.throwIfAborted();
    if (poll) clearInterval(poll);
    // 304 Not Modified: curl writes nothing to the tmp path. Leave the
    // existing target in place and return without renaming.
    if (!existsSync(tmpPath) || statSync(tmpPath).size === 0) {
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // best effort
        }
      }
      if (existsSync(targetPath) && opts.onProgress) {
        const size = statSync(targetPath).size;
        opts.onProgress(size, size);
      }
      return { published: false };
    }
    checkSpace();
    if (spaceError) throw spaceError;
    // One final update so the client sees 100%.
    if (opts.onProgress) {
      try {
        opts.onProgress(statSync(tmpPath).size, totalBytes);
      } catch {
        // best effort
      }
    }
    await opts.beforePublish?.(tmpPath);
    opts.signal?.throwIfAborted();
    let published = false;
    const publish = (): void => {
      opts.signal?.throwIfAborted();
      if (published) throw new Error("Atomic download publish callback invoked more than once");
      renameSync(tmpPath, targetPath);
      published = true;
    };
    const commit = async () => {
      if (opts.withPublishLock) {
        await opts.withPublishLock(publish);
        if (!published) {
          throw new Error("Atomic download publish lock resolved without publishing the temp file");
        }
      } else {
        publish();
      }
    };
    if (opts.publication === "data-output") await publishDataChange(commit);
    else await commit();
    return { published: true };
  } catch (err) {
    if (poll) clearInterval(poll);
    if (!spaceError && (err as { exitCode?: number }).exitCode === CURL_FILE_TOO_LARGE)
      checkSpace(true);
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // best effort
      }
    }
    throw spaceError ?? err;
  }
}
