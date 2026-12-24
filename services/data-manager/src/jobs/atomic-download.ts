import { existsSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
  const rand = Math.random().toString(36).slice(2, 10);
  const tmpPath = `${targetPath}.tmp.${rand}`;

  // Probe the total content length up-front so the CLI can render a real
  // percentage. Best-effort; failures are fine — the CLI will just show
  // bytes-downloaded without a total.
  let totalBytes: number | undefined;
  if (opts.onProgress) {
    try {
      const head = await execa("curl", ["-sIL", url], {
        timeout: 15_000,
        cancelSignal: opts.signal,
      });
      const match = head.stdout.match(/^\s*content-length:\s*(\d+)/im);
      if (match?.[1]) totalBytes = Number(match[1]);
    } catch {
      // ignore — totalBytes stays undefined
    }
  }
  opts.signal?.throwIfAborted();

  // Skip the download entirely if the upstream resource hasn't changed since
  // we last fetched it. `curl -R` gives the file the upstream time and
  // `curl -z <file>` sends it back as `If-Modified-Since`. On 304 curl exits 0
  // with no output.
  const args = ["-fSLR", ...CURL_STALL_ARGS, "-o", tmpPath];
  if (opts.onlyIfNewer !== false && existsSync(targetPath)) {
    args.push("-z", targetPath);
  }
  args.push(url);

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
  const poll = opts.onProgress
    ? setInterval(() => {
        try {
          const size = statSync(tmpPath).size;
          opts.onProgress?.(size, totalBytes);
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
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // best effort
      }
    }
    throw err;
  }
}
