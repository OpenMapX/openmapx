import { overpassQuery, setOverpassFallbackReporter } from "@openmapx/core";
import {
  enablePublicOverpassPolicy,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
import { afterEach, expect, it, vi } from "vitest";
import { getMetrics, resetMetricsForTests } from "../metrics";
import { installOsmQueryFallbackReporter } from "../osm-query-fallback";

afterEach(async () => {
  setOverpassFallbackReporter();
  setOsmQueryEngineState(null);
  vi.unstubAllGlobals();
  await resetMetricsForTests();
});
it("public_hops_logged_and_counted by the API reporter", async () => {
  const log = { warn: vi.fn() };
  installOsmQueryFallbackReporter(log);
  enablePublicOverpassPolicy();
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
      url.includes("kumi") ? Response.json({ elements: [] }) : new Response(null, { status: 503 }),
    ),
  );
  await overpassQuery("[out:json];node(1);out;");
  await overpassQuery("[out:json];node(2);out;");
  expect(log.warn.mock.calls).toEqual([
    ["osm query fell back from regol-server to overpass: unavailable"],
    ["osm query fell back from overpass to overpass-api.de: unavailable"],
    ["osm query fell back from overpass-api.de to overpass.kumi.systems: unavailable"],
    ["osm query fell back from regol-server to overpass.kumi.systems: cooldown"],
    ["osm query fell back from overpass to overpass.kumi.systems: cooldown"],
  ]);
  const metrics = await getMetrics().renderPrometheus();
  for (const from of ["regol-server", "overpass"]) {
    expect(metrics).toContain(
      `openmapx_osm_query_fallback_total{from="${from}",to="overpass.kumi.systems",reason="cooldown",otel_scope_name="openmapx-transit"} 1`,
    );
  }
  for (const [from, to] of [
    ["regol-server", "overpass"],
    ["overpass", "overpass-api.de"],
    ["overpass-api.de", "overpass.kumi.systems"],
  ]) {
    expect(metrics).toContain(
      `openmapx_osm_query_fallback_total{from="${from}",to="${to}",reason="unavailable",otel_scope_name="openmapx-transit"} 1`,
    );
  }
});
