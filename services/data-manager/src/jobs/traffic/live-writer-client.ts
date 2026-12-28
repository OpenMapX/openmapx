import { Worker } from "node:worker_threads";
import { entryExecArgv } from "../../utils/entry-module.js";
import type { LiveWriterRequest, LiveWriterResponse } from "./live-writer-protocol.js";
import type { WriteLiveTrafficDeps, WriteLiveTrafficResult } from "./write-live.js";

/** One process-owned writer. No queue, retries, or timeout-based lock release. */
export function createLiveTrafficWriter(
  options: {
    workerUrl?: URL;
    shutdownTimeoutMs?: number;
    /** Terminal failure, delivered only after the thread has stopped. */
    onFailure?: (error: Error) => void;
  } = {},
) {
  let worker: Worker | undefined;
  let failed: Error | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  let nextId = 0;
  let sentGraphDataKey: string | undefined;
  let sentWaysRef: WriteLiveTrafficDeps["waysToEdges"] | undefined;
  let sentShortcutsRef: WriteLiveTrafficDeps["shortcuts"] | undefined;
  const clearCachedGraphData = () => {
    sentGraphDataKey = undefined;
    sentWaysRef = undefined;
    sentShortcutsRef = undefined;
  };
  let pending:
    | {
        id: number;
        resolve: (result: WriteLiveTrafficResult) => void;
        reject: (error: Error) => void;
        logger: WriteLiveTrafficDeps["logger"];
        settled: Promise<void>;
      }
    | undefined;
  const fail = (error: Error) => {
    failed ??= error;
    clearCachedGraphData();
    const current = pending;
    pending = undefined;
    current?.reject(error);
    worker?.unref();
  };
  const start = () => {
    if (worker) return worker;
    const entry = options.workerUrl ?? new URL("./live-writer-worker.ts", import.meta.url);
    worker = new Worker(entry, { execArgv: entryExecArgv(entry) });
    worker.on("error", fail);
    worker.on("exit", (code) => {
      const error = failed ?? new Error(`Live traffic writer exited (${code})`);
      fail(error);
      if (!closed) options.onFailure?.(error);
    });
    worker.on("message", (message: LiveWriterResponse) => {
      const current = pending;
      if (!current || current.id !== message.id) return;
      if (message.type === "warning") {
        try {
          current.logger?.warn(message.message, message.extra);
        } catch {
          /* Logging must not strand a write. */
        }
        return;
      }
      pending = undefined;
      worker?.unref();
      if (message.type === "result") {
        current.resolve(message.result);
      } else {
        clearCachedGraphData();
        current.reject(
          Object.assign(new Error(message.error.message), {
            name: message.error.name,
            code: message.error.code,
          }),
        );
      }
    });
    return worker;
  };
  return {
    write(deps: WriteLiveTrafficDeps): Promise<WriteLiveTrafficResult> {
      if (closed) return Promise.reject(new Error("Live traffic writer closed"));
      if (failed) return Promise.reject(failed);
      if (pending) return Promise.reject(new Error("Live traffic writer busy"));
      const { logger, graphDataKey, ...payload } = deps;
      const id = ++nextId;
      let resolve!: (result: WriteLiveTrafficResult) => void;
      let reject!: (error: Error) => void;
      const result = new Promise<WriteLiveTrafficResult>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      pending = {
        id,
        resolve,
        reject,
        logger,
        settled: result.then(
          () => undefined,
          () => undefined,
        ),
      };
      try {
        const hasGraphKey = typeof graphDataKey === "string" && graphDataKey.length > 0;
        const canReuse =
          hasGraphKey &&
          worker !== undefined &&
          sentGraphDataKey === graphDataKey &&
          sentWaysRef === payload.waysToEdges &&
          sentShortcutsRef === payload.shortcuts;
        const owner = start();
        owner.ref();
        if (canReuse) {
          const { waysToEdges: _ways, shortcuts: _shortcuts, ...lightPayload } = payload;
          owner.postMessage({
            id,
            deps: lightPayload,
            reuseGraphDataKey: graphDataKey,
          } satisfies LiveWriterRequest);
        } else if (hasGraphKey) {
          owner.postMessage({
            id,
            deps: payload,
            cacheGraphDataKey: graphDataKey,
          } satisfies LiveWriterRequest);
          sentGraphDataKey = graphDataKey;
          sentWaysRef = payload.waysToEdges;
          sentShortcutsRef = payload.shortcuts;
        } else {
          owner.postMessage({ id, deps: payload } satisfies LiveWriterRequest);
          clearCachedGraphData();
        }
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        fail(failure);
        if (worker) void worker.terminate();
        else if (!closed) options.onFailure?.(failure);
      }
      return result;
    },
    close(): Promise<void> {
      if (closing) return closing;
      closed = true;
      clearCachedGraphData();
      closing = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          if (pending)
            await Promise.race([
              pending.settled,
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, options.shutdownTimeoutMs ?? 5_000);
              }),
            ]);
        } finally {
          if (timer) clearTimeout(timer);
          // Wait for actual thread exit. A partial write's lock/journal belongs
          // to independent supervisor recovery, never to this timeout.
          await worker?.terminate();
        }
      })();
      return closing;
    },
  };
}
