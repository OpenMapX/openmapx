import { parentPort } from "node:worker_threads";
import type { LiveWriterRequest, LiveWriterResponse } from "./live-writer-protocol.js";
import type { ShortcutEdges } from "./shortcut-edges.js";
import type { WayEdge } from "./ways-to-edges.js";
import { writeLiveTraffic } from "./write-live.js";

if (!parentPort) throw new Error("Live writer requires a worker thread");
const port = parentPort;
let busy = false;
let cachedGraphData: {
  key: string;
  waysToEdges: Map<number, WayEdge[]>;
  shortcuts: readonly ShortcutEdges[] | null | undefined;
} | null = null;
const reply = (message: LiveWriterResponse) => port.postMessage(message);
port.on("message", async (message: LiveWriterRequest) => {
  const { id } = message;
  if (busy) {
    reply({ id, type: "error", error: { name: "Error", message: "Live traffic writer busy" } });
    return;
  }
  busy = true;
  let warnings = 0;
  try {
    let waysToEdges: Map<number, WayEdge[]>;
    let shortcuts: readonly ShortcutEdges[] | null | undefined;
    if (message.reuseGraphDataKey !== undefined) {
      if (!cachedGraphData || cachedGraphData.key !== message.reuseGraphDataKey) {
        throw new Error(
          `Live traffic writer graph cache mismatch (requested ${message.reuseGraphDataKey}, cached ${cachedGraphData?.key ?? "none"})`,
        );
      }
      waysToEdges = cachedGraphData.waysToEdges;
      shortcuts = cachedGraphData.shortcuts;
    } else if (message.cacheGraphDataKey !== undefined) {
      if (!message.cacheGraphDataKey) {
        throw new Error("Live traffic writer cacheGraphDataKey must be non-empty");
      }
      cachedGraphData = {
        key: message.cacheGraphDataKey,
        waysToEdges: message.deps.waysToEdges,
        shortcuts: message.deps.shortcuts,
      };
      waysToEdges = cachedGraphData.waysToEdges;
      shortcuts = cachedGraphData.shortcuts;
    } else {
      cachedGraphData = null;
      waysToEdges = message.deps.waysToEdges;
      shortcuts = message.deps.shortcuts;
    }
    const result = await writeLiveTraffic({
      ...message.deps,
      waysToEdges,
      ...(shortcuts !== undefined ? { shortcuts } : {}),
      logger: {
        warn(msg, extra) {
          // A stale graph may reject millions of edges; bound messages and sizes.
          if (warnings++ >= 20) return;
          const bounded = Object.fromEntries(
            Object.entries(extra ?? {})
              .slice(0, 10)
              .map(([key, value]) => [
                key,
                typeof value === "number" || typeof value === "boolean"
                  ? value
                  : String(value).slice(0, 1024),
              ]),
          );
          reply({ id, type: "warning", message: msg.slice(0, 1024), extra: bounded });
        },
      },
    });
    reply({ id, type: "result", result });
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    reply({
      id,
      type: "error",
      error: {
        name: err.name ?? "Error",
        message: String(err.message ?? error).slice(0, 4096),
        code: err.code,
      },
    });
  } finally {
    busy = false;
  }
});
