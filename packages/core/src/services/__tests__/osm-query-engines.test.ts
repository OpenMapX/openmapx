import { afterEach, expect, it } from "vitest";
import { orderOsmQueryEngineIds } from "../../utils/osm-query-state";
import {
  getOsmQueryEngineState,
  resolvePlatformEndpoint,
  setOsmQueryEngineState,
} from "../../utils/platform-endpoints";
import { isOsmQueryEngineCandidate, osmQueryEngineStateFor } from "../osm-query-engines";
import type { LoadedService } from "../types";

function engine(id: string): LoadedService {
  return {
    manifest: {
      id,
      name: id,
      version: "1",
      quality: "built-in",
      provides: ["osm-query"],
      container: { image: "test", tag: "1", expose: [80] },
    },
    directory: "/test",
    isBuiltIn: true,
    enabled: false,
  };
}
afterEach(() => setOsmQueryEngineState(null));

it("requires a reachable non-host provider with an exposed port, independent of selection", () => {
  const service = engine("community");
  expect(isOsmQueryEngineCandidate(service)).toBe(true);
  service.isBuiltIn = false;
  expect(isOsmQueryEngineCandidate(service)).toBe(false);
  service.extension = { id: "community", approvedGrants: ["reachable-by-platform"] };
  expect(isOsmQueryEngineCandidate(service)).toBe(true);
  service.manifest.container.networkMode = "host";
  expect(isOsmQueryEngineCandidate(service)).toBe(false);
  delete service.manifest.container.networkMode;
  service.manifest.container.expose = [];
  expect(isOsmQueryEngineCandidate(service)).toBe(false);
});

it.each([
  ["auto", ["regol-server", "overpass", "a", "z"]],
  ["disabled", ["regol-server", "overpass", "a", "z"]],
  ["overpass", ["overpass", "regol-server", "a", "z"]],
] as const)("orders enabled providers with primary %s", (primary, expected) => {
  expect(orderOsmQueryEngineIds(["z", "overpass", "a", "regol-server"], primary)).toEqual(expected);
});

it("uses valid seeded endpoints in auto order until the registry takes over", () => {
  const env = {
    OPENMAPX_OSM_QUERY_ENGINES: "overpass:80,bad/url:80,low:0,high:65536,regol-server:8080",
  };
  const seeded = getOsmQueryEngineState(env);
  expect(seeded.engines).toEqual([
    { serviceId: "regol-server", url: "http://openmapx-regol-server:8080" },
    { serviceId: "overpass", url: "http://openmapx-overpass:80" },
  ]);
  setOsmQueryEngineState({ selectionVerified: true, engines: [], allowPublicOverpass: false });
  expect(resolvePlatformEndpoint("overpass", { selfHostedUrl: "http://stale" }, env)).toBeNull();
  setOsmQueryEngineState(null);
  expect(getOsmQueryEngineState(env)).toEqual(seeded);
});

it("recovers applied but unloaded providers without reviving ineligible or unselected ones", () => {
  const state = osmQueryEngineStateFor(
    [engine("overpass"), { ...engine("untrusted"), isBuiltIn: false }],
    new Set(["overpass", "unloaded", "missing", "untrusted"]),
    { selectionVerified: true, primaryEngine: "auto", allowPublicOverpass: false },
    { OPENMAPX_OSM_QUERY_ENGINES: "unloaded:1234,not-applied:80,untrusted:80" },
  );
  expect(state.engines).toEqual([
    { serviceId: "overpass", url: "http://openmapx-overpass:80" },
    { serviceId: "unloaded", url: "http://openmapx-unloaded:1234" },
  ]);
});
