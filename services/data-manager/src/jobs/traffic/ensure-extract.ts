import { runOpsOperation } from "../../ops-client.js";
import { TrafficMaintenancePreflightError } from "./preflight-error.js";

interface TrafficExtractLogger {
  info: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface EnsureTrafficExtractDeps {
  logger?: TrafficExtractLogger;
  /**
   * Skip the presence check and rebuild unconditionally. Used by the guard
   * cron once it has already determined the extract is stale — re-checking
   * presence there would be a no-op since the file exists, just outdated.
   */
  force?: boolean;
}

export interface EnsureTrafficExtractResult {
  built: boolean;
}

/**
 * Ensures the Valhalla container has a `traffic.tar` extract at
 * `mjolnir.traffic_extract` before anything tries to mmap it (the
 * live-speed writer needs the tar to already exist).
 *
 * Ordering constraint: the extract is sized to the graph's directed-edge
 * count at build time and cannot grow in place. Any Valhalla tile rebuild
 * (new OSM PBF) invalidates it, and a stale extract doesn't fail soft —
 * Valhalla throws mid-request when a traffic tile's `directed_edge_count`
 * disagrees with the graph tile it maps to. `isTrafficExtractStale` +
 * `cron.ts`'s guard cron detect that condition and call this with
 * `force: true` to rebuild eagerly rather than let it surface at request
 * time.
 */
export async function ensureTrafficExtract(
  deps: EnsureTrafficExtractDeps = {},
): Promise<EnsureTrafficExtractResult> {
  // The whole build/validate/chown/restart sequence is host authority and lives
  // in the operations agent. Data-manager holds no Docker socket and names no
  // container, config path, or argv.
  if (!deps.force && !(await isTrafficExtractStale())) {
    deps.logger?.info("traffic-extract: already present");
    return { built: false };
  }
  deps.logger?.info("traffic-extract: building");
  const result = await runOpsOperation({
    kind: "valhalla.traffic.maintain",
    plan: "rebuild-extract",
  });
  return { built: result.changed };
}

/**
 * True when a rebuild is due: the traffic extract is missing outright, or the
 * graph tiles directory is newer than it (a prior tile rebuild invalidated
 * the edge-count-sized extract). Used by the slow guard cron in `cron.ts` —
 * see the ordering-constraint note on `ensureTrafficExtract`.
 */
export async function isTrafficExtractStale(): Promise<boolean> {
  let result: Awaited<ReturnType<typeof runOpsOperation<"valhalla.traffic.inspect">>>;
  try {
    result = await runOpsOperation({ kind: "valhalla.traffic.inspect" });
  } catch (cause) {
    throw new TrafficMaintenancePreflightError(cause);
  }
  // `unknown` means the agent could not read the tile directory while an
  // extract exists. Treat that as not-stale so an inconclusive probe never
  // triggers a needless rebuild-and-restart of Valhalla.
  return result.state === "not_ready";
}
