import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { setTimeout as processGroupDelay } from "node:timers/promises";
import { itemAt } from "@openmapx/core/item-at";
import {
  CAPABILITY_TTL_MS,
  OPERATOR_METADATA_DIR,
  parseCapabilityKey,
  TRANSITOUS_RUNNER_MAX_OUTPUT_BYTES,
  TRANSITOUS_RUNNER_PROTOCOL_VERSION,
  TRANSITOUS_RUNNER_TIMEOUT_MS,
  type TransitousRunnerRequest,
  type TransitousRunnerResult,
  type TransitousRunnerScript,
  transitousRunnerArgv,
  verifyTransitousCapability,
} from "@openmapx/core/transitous-runner";

/**
 * Executes one upstream Transitous script under a fixed entrypoint.
 *
 * The runner never receives a command, a working directory, or argv from its
 * caller. It resolves the argv itself from the typed script union, runs it in
 * its own read-only catalog checkout, and bounds the run by time and output.
 */

export interface TransitousRunnerOptions {
  /** Read-only checkout of the pinned catalog. */
  catalogDir: string;
  /** Writable staging directory the scripts may produce into. */
  stagingDir: string;
  /** Shared signing key for capability tokens. Never leaves this process. */
  capabilityKey: Buffer | Uint8Array;
  timeoutMs?: number;
  maxOutputBytes?: number;
  spawnImpl?: typeof spawn;
  now?: () => number;
}

/**
 * The only variables from this container's own environment that upstream code
 * may see. Each names a path this service already mounts; none is a platform
 * credential, and the caller cannot add to the list — a request carries no
 * environment at all.
 */
const FORWARDED_ENV = ["TRANSITOUS_FEED_PROXY_KEY_FILE"] as const;

export class TransitousRunnerError extends Error {
  constructor(
    readonly reason: "authorization" | "validation" | "isolation",
    message: string,
  ) {
    super(message);
    this.name = "TransitousRunnerError";
  }
}

/**
 * Refuse a feed path that escapes the catalog. The schema already anchors the
 * shape; this proves the *resolved* path is still inside the read-only mount,
 * which is what a symlink inside the checkout could otherwise defeat.
 */
function assertInsideCatalog(catalogDir: string, relativePath: string, confinedTo?: string): void {
  if (isAbsolute(relativePath)) {
    throw new TransitousRunnerError("isolation", "Feed path must be catalog-relative");
  }
  const root = realpathSync(catalogDir);
  const candidate = resolve(root, relativePath);
  if (candidate === root || !candidate.startsWith(`${root}${sep}`)) {
    throw new TransitousRunnerError("isolation", "Feed path escapes the catalog");
  }
  let canonical: string;
  try {
    canonical = realpathSync(candidate);
  } catch {
    // A feed file the catalog does not contain is a validation failure, not a
    // reason to run anything.
    throw new TransitousRunnerError("validation", "Feed path is not present in the catalog");
  }
  // Operator metadata is reached through the catalog's `downloads` symlink, so
  // its canonical path legitimately lands outside the checkout. It is then
  // confined to that one staging directory instead.
  const boundary = confinedTo === undefined ? root : realpathSync(resolve(root, confinedTo));
  if (!canonical.startsWith(`${boundary}${sep}`)) {
    throw new TransitousRunnerError("isolation", "Feed path escapes the catalog through a symlink");
  }
  if (!statSync(canonical).isFile()) {
    throw new TransitousRunnerError("validation", "Feed path is not a regular file");
  }
}

/**
 * Decode captured stdout/stderr chunks lossily as UTF-8 and bound the resulting
 * encoded UTF-8 byte length to `maxOutputBytes`.
 *
 * Valid UTF-8 never expands during decoding, so the common case returns after a
 * single native `Buffer.byteLength` check with zero per-codepoint JS iteration.
 * Only when invalid or split byte sequences expand into 3-byte U+FFFD
 * replacement characters beyond `maxOutputBytes` do we scan UTF-16 code units
 * to find the exact prefix that fits without splitting a surrogate pair.
 */
export function boundCapturedOutput(
  outputChunks: readonly Buffer[],
  capturedBytes: number,
  maxOutputBytes: number,
  initialTruncated: boolean,
): { output: string; truncated: boolean } {
  if (capturedBytes <= 0 || outputChunks.length === 0) {
    return { output: "", truncated: initialTruncated };
  }
  const single = outputChunks.length === 1 ? outputChunks[0] : undefined;
  const raw =
    single && single.byteLength === capturedBytes
      ? single
      : Buffer.concat(outputChunks, capturedBytes);
  const decoded = raw.toString("utf8");
  if (Buffer.byteLength(decoded, "utf8") <= maxOutputBytes) {
    return { output: decoded, truncated: initialTruncated };
  }
  let end = 0;
  let outputBytes = 0;
  while (end < decoded.length) {
    const code = decoded.charCodeAt(end);
    let step = 1;
    let charBytes: number;
    if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      end + 1 < decoded.length &&
      decoded.charCodeAt(end + 1) >= 0xdc00 &&
      decoded.charCodeAt(end + 1) <= 0xdfff
    ) {
      step = 2;
      charBytes = 4;
    } else {
      charBytes = 3;
    }
    if (outputBytes + charBytes > maxOutputBytes) {
      break;
    }
    outputBytes += charBytes;
    end += step;
  }
  return { output: decoded.slice(0, end), truncated: true };
}

export function createTransitousRunner(options: TransitousRunnerOptions) {
  const timeoutMs = options.timeoutMs ?? TRANSITOUS_RUNNER_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? TRANSITOUS_RUNNER_MAX_OUTPUT_BYTES;
  const spawnImpl = options.spawnImpl ?? spawn;
  const now = options.now ?? (() => Date.now());

  /**
   * Nonces already honoured, with the wall-clock time they were seen. A nonce
   * only has to be remembered for as long as its token could still verify, so
   * the set is swept rather than grown without bound.
   */
  const spentNonces = new Map<string, number>();

  /** Consume a capability. A token authorizes exactly one execution. */
  function consumeCapability(capability: string, run: TransitousRunnerScript): void {
    const at = now();
    for (const [nonce, seenAt] of spentNonces) {
      if (at - seenAt > CAPABILITY_TTL_MS) spentNonces.delete(nonce);
    }
    const verified = verifyTransitousCapability(options.capabilityKey, capability, run, at);
    if (!verified.ok) {
      // The reason is deliberately not surfaced to the caller: a client that can
      // tell "forged" from "expired" learns whether it holds a real key.
      throw new TransitousRunnerError("authorization", "Capability is not valid for this run");
    }
    if (spentNonces.has(verified.nonce)) {
      throw new TransitousRunnerError("authorization", "Capability has already been used");
    }
    spentNonces.set(verified.nonce, at);
  }

  function prepareRun(run: TransitousRunnerScript): readonly string[] {
    const argv = transitousRunnerArgv(run);
    if (run.script === "fetch") assertInsideCatalog(options.catalogDir, run.feedPath);
    if (run.script === "fetch-operator") {
      assertInsideCatalog(options.catalogDir, itemAt(argv, 1), OPERATOR_METADATA_DIR);
    }
    return argv;
  }

  async function execute(
    argv: readonly string[],
    signal: AbortSignal,
  ): Promise<TransitousRunnerResult> {
    const startedAt = Date.now();
    return await new Promise<TransitousRunnerResult>((resolvePromise) => {
      // Detached so the whole process group can be signalled: upstream scripts
      // spawn their own children, and killing only the parent would leave them
      // running past the deadline.
      const child = spawnImpl("python3", argv, {
        cwd: options.catalogDir,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        // Nothing from this service's environment is forwarded beyond the
        // declared allowlist: upstream code must never see a platform secret or
        // an agent token.
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: options.stagingDir,
          TMPDIR: options.stagingDir,
          ...Object.fromEntries(
            FORWARDED_ENV.flatMap((name) => {
              const value = process.env[name];
              return value ? [[name, value]] : [];
            }),
          ),
        },
      });

      const outputChunks: Buffer[] = [];
      let capturedBytes = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;
      const capture = (chunk: Buffer) => {
        if (truncated || chunk.byteLength === 0) return;
        const remaining = maxOutputBytes - capturedBytes;
        if (remaining <= 0) {
          truncated = true;
          return;
        }
        if (chunk.byteLength > remaining) {
          outputChunks.push(chunk.subarray(0, remaining));
          capturedBytes += remaining;
          truncated = true;
        } else {
          outputChunks.push(chunk);
          capturedBytes += chunk.byteLength;
        }
      };
      child.stdout?.on("data", capture);
      child.stderr?.on("data", capture);

      const terminate = () => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      };
      const abort = () => terminate();
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      const timer = setTimeout(() => {
        timedOut = true;
        truncated = true;
        terminate();
      }, timeoutMs);

      const settle = (exitCode: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        // Child output is arbitrary bytes. Decode lossily, then bound the
        // resulting UTF-8 string too: a replacement character for a partial or
        // invalid sequence can occupy more bytes than the input it replaced.
        const bounded = boundCapturedOutput(outputChunks, capturedBytes, maxOutputBytes, truncated);
        resolvePromise({
          version: TRANSITOUS_RUNNER_PROTOCOL_VERSION,
          ok: exitCode === 0,
          exitCode,
          output: bounded.output,
          truncated: bounded.truncated,
          durationMs: Date.now() - startedAt,
        });
      };
      child.on("close", (code) => {
        // A parent exit does not prove its detached descendants have exited.
        // Poll only the original group; never report containment while it lives.
        void (async () => {
          for (;;) {
            if (child.pid === undefined) break;
            try {
              process.kill(-child.pid, 0);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
              await processGroupDelay(100);
              continue;
            }
            await processGroupDelay(100);
          }
          // A clean parent exit can precede the deadline that kills its descendants.
          settle(signal.aborted || (timedOut && code === 0) ? 1 : (code ?? 1));
        })();
      });
      child.on("error", () => {
        /* close follows spawn/stdio failure; await it */
      });
    });
  }

  type OwnedRun = {
    requestDigest: string;
    controller: AbortController;
    state: "running" | "cancel_pending" | "terminal";
    result?: TransitousRunnerResult;
    finishedAt?: number;
    completion: Promise<void>;
  };
  const retained = new Map<string, OwnedRun>();
  let closing = false;
  let shutdown: Promise<void> | undefined;
  const address = (request: TransitousRunnerRequest) =>
    createHash("sha256").update(request.capability).digest("hex");
  const requestDigest = (request: TransitousRunnerRequest) =>
    createHash("sha256").update(JSON.stringify(request.run)).digest("hex");
  function find(request: TransitousRunnerRequest) {
    const row = retained.get(address(request));
    if (!row || row.requestDigest !== requestDigest(request))
      throw new TransitousRunnerError("authorization", "Original runner identity is unknown");
    return row;
  }
  const snapshot = (row: OwnedRun) => ({
    version: 1 as const,
    state: row.state,
    ...(row.result ? { result: row.result } : {}),
  });
  function cancel(row: OwnedRun) {
    if (row.state !== "terminal") {
      row.state = "cancel_pending";
      row.controller.abort();
    }
  }
  return {
    shutdown() {
      if (shutdown) return shutdown;
      closing = true;
      const active = [...retained.values()].filter((row) => row.state !== "terminal");
      for (const row of active) cancel(row);
      shutdown = Promise.all(active.map((row) => row.completion)).then(() => undefined);
      return shutdown;
    },
    inspect(request: TransitousRunnerRequest) {
      return snapshot(find(request));
    },
    acknowledge(request: TransitousRunnerRequest) {
      const row = find(request);
      if (row.state !== "terminal") throw Error("Runner remains active");
      retained.delete(address(request));
      return { acknowledged: true };
    },
    cancel(request: TransitousRunnerRequest) {
      const row = find(request);
      cancel(row);
      return snapshot(row);
    },
    async run(request: TransitousRunnerRequest): Promise<TransitousRunnerResult> {
      if (closing) throw Error("Runner is shutting down");
      for (const [key, row] of retained)
        if (row.finishedAt !== undefined && now() - row.finishedAt > 24 * 3600000)
          retained.delete(key);
      if (retained.size >= 256)
        throw new TransitousRunnerError("isolation", "Retained runner capacity is full");
      consumeCapability(request.capability, request.run);
      // Nonrejecting completion exists before execute can spawn or reject.
      // Shutdown owns containment, while the request still owns its result.
      let complete!: () => void;
      const completion = new Promise<void>((resolve) => {
        complete = resolve;
      });
      const row: OwnedRun = {
        requestDigest: requestDigest(request),
        controller: new AbortController(),
        state: "running",
        completion,
      };
      retained.set(address(request), row);
      // The retained identity precedes the actual spawn. Disconnecting the
      // POST reader never owns this process group or its cancellation.
      try {
        let argv: readonly string[];
        try {
          argv = prepareRun(request.run);
        } catch (error) {
          // Only this synchronous preparation phase proves no process ran.
          // Preserve the original POST error while retaining its known outcome.
          row.result = {
            version: TRANSITOUS_RUNNER_PROTOCOL_VERSION,
            ok: false,
            exitCode: 1,
            output: "",
            truncated: false,
            durationMs: 0,
          };
          row.state = "terminal";
          row.finishedAt = now();
          throw error;
        }
        const result = await execute(argv, row.controller.signal);
        row.result = result;
        row.state = "terminal";
        row.finishedAt = now();
        return result;
      } finally {
        complete();
      }
    },
  };
}

/**
 * Load the capability signing key. The file is bind-mounted read-only into both
 * this service and its one caller, and is the sole shared secret between them.
 */
export function readCapabilityKey(path: string): Buffer {
  return parseCapabilityKey(readFileSync(path, "utf8"));
}
