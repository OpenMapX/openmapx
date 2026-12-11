import { setOverpassFallbackReporter } from "@openmapx/core";
import { getMetrics } from "./metrics";

/** Install once at API boot; no query text or coordinates enter logs or labels. */
export function installOsmQueryFallbackReporter(log: { warn(message: string): void }): void {
  setOverpassFallbackReporter((from, to, reason) => {
    log.warn(`osm query fell back from ${from} to ${to}: ${reason}`);
    getMetrics().osmQueryFallbackCounter.add(1, { from, to, reason });
  });
}
