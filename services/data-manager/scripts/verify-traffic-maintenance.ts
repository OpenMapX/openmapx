import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import type { DataExecutionContext } from "../src/jobs/execution/runtime.js";
import { withDataExecutionScope } from "../src/jobs/execution/worker-scope.js";
import { requestTrafficMaintenance } from "../src/jobs/traffic/maintenance.js";
import { withPrivateFixture } from "./traffic-maintenance-fixture.js";

// The probe runs against a private, disposable fixture only. Supply the same
// run id after killing this process to pick up the original request.
const [root, runId] = process.argv.slice(2);
assert.ok(root && /^\/(?:private\/)?tmp\/openmapx-traffic-[a-zA-Z0-9]+$/.test(root));
assert.ok(runId && /^[a-zA-Z0-9-]+$/.test(runId));
const TRAFFIC_DATA_ROOT = root;
const ROUTE_URL = "http://127.0.0.1:51870/route";
process.env.TRAFFIC_VALHALLA_URL = new URL(ROUTE_URL).origin;
delete process.env.TRAFFIC_TAR_PATH;
const result = await withPrivateFixture(
  root,
  `${root}/valhalla/osm-pbf`,
  async () => {
    const context = {
      dataRoot: root,
      execution: {
        deadlineAt: Date.now() + 90_000,
        fingerprint: createHash("sha256").update(runId).digest("hex"),
      },
      targetAuthority: {},
      record: async () => ({ input: { kind: "traffic-maintenance" } }),
      assertForward: async () => {},
      signal: AbortSignal.timeout(90_000),
    } as unknown as DataExecutionContext;
    return withDataExecutionScope(context, () =>
      requestTrafficMaintenance({ plan: "rebuild-extract" }),
    );
  },
  process.geteuid?.(),
);
assert.equal(result.changed, true);
const manifest = JSON.parse(
  await readFile(`${TRAFFIC_DATA_ROOT}/valhalla/osm-pbf/traffic-generations.json`, "utf8"),
) as Record<string, unknown>;
assert.equal(manifest.graphGeneration, manifest.extractGeneration);
assert.equal(manifest.graphGeneration, manifest.waysToEdgesGeneration);
await assert.rejects(access(`${TRAFFIC_DATA_ROOT}/valhalla/osm-pbf/.traffic-maintenance.json`));

const response = await fetch(ROUTE_URL, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    locations: [
      { lat: 52, lon: 12.996 },
      { lat: 52, lon: 13.024 },
    ],
    costing: "auto",
    date_time: { type: 0 },
  }),
});
const route = (await response.json()) as { trip?: { summary?: { length?: number } } };
assert.ok(response.ok, `synthetic route failed with HTTP ${response.status}`);
assert.ok(
  typeof route.trip?.summary?.length === "number" && route.trip.summary.length < 2,
  "synthetic route did not recover after maintenance",
);

process.stdout.write(
  `${JSON.stringify({ result, baselineKm: route.trip.summary.length }, null, 2)}\n`,
);
