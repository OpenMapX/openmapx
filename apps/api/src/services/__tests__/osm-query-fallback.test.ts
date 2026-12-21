import { overpassQuery, setOverpassFallbackReporter } from "@openmapx/core";
import { setOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import { afterEach, expect, it, vi } from "vitest";
import { getMetrics, resetMetricsForTests } from "../metrics";
import { installOsmQueryFallbackReporter } from "../osm-query-fallback";

afterEach(async () => {
  setOverpassFallbackReporter();
  setOsmQueryEngineState(null);
  vi.unstubAllGlobals();
  await resetMetricsForTests();
});
it("local hops logged and counted by the API reporter", async () => {
  const log = { warn: vi.fn() };
  installOsmQueryFallbackReporter(log);
  setOsmQueryEngineState({
    selectionVerified: true,
    engines: [
      { serviceId: "regol-server", url: "http://regol:8080" },
      { serviceId: "overpass", url: "http://overpass:80" },
    ],
    allowPublicOverpass: true,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.includes("overpass")
        ? Response.json({ elements: [] })
        : new Response(null, { status: 503 }),
    ),
  );
  await overpassQuery("[out:json];node(1);out;");
  await overpassQuery("[out:json];node(2);out;");
  expect(log.warn.mock.calls).toEqual([
    ["osm query fell back from regol-server to overpass: unavailable"],
    ["osm query fell back from regol-server to overpass: cooldown"],
  ]);
  const metrics = await getMetrics().renderPrometheus();
  const from = "regol-server",
    to = "overpass";
  for (const reason of ["cooldown", "unavailable"]) {
    expect(metrics).toContain(
      `openmapx_osm_query_fallback_total{from="${from}",to="${to}",reason="${reason}",otel_scope_name="openmapx-transit"} 1`,
    );
  }
});
