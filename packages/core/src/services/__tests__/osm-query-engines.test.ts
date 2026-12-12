import { afterEach, describe, expect, it } from "vitest";
import {
  enablePublicOverpassPolicy,
  getOsmQueryEngineState,
  parseOsmQueryEngineSeed,
  resolvePlatformEndpoint,
  setOsmQueryEngineState,
} from "../../utils/platform-endpoints";
import {
  isOsmQueryEngineCandidate,
  orderOsmQueryEngines,
  osmQueryEngineStateFor,
} from "../osm-query-engines";
import type { LoadedService } from "../types";

function engine(id: string, port = 80): LoadedService {
  return {
    manifest: {
      id,
      name: id,
      version: "1",
      quality: "built-in",
      provides: ["osm-query"],
      container: { image: "test", tag: "1", expose: [port] },
    },
    directory: "/test",
    isBuiltIn: true,
    enabled: false,
  };
}
afterEach(() => setOsmQueryEngineState(null));
describe("OSM query engines", () => {
  it("candidate excludes community providers without reachable-by-platform and ignores enabled", () => {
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
  it("auto orders regol-server before overpass, then others by ID", () => {
    expect(orderOsmQueryEngines(["z", "overpass", "a", "regol-server"], "auto")).toEqual([
      "regol-server",
      "overpass",
      "a",
      "z",
    ]);
  });
  it("primary overpass orders overpass first; an absent primary behaves like auto", () => {
    expect(orderOsmQueryEngines(["regol-server", "overpass"], "overpass")).toEqual([
      "overpass",
      "regol-server",
    ]);
    expect(orderOsmQueryEngines(["overpass", "regol-server"], "disabled")).toEqual([
      "regol-server",
      "overpass",
    ]);
  });
  it("seed gives alias urls in auto order", () => {
    expect(
      getOsmQueryEngineState({ OPENMAPX_OSM_QUERY_ENGINES: "overpass:80,regol-server:8080" }),
    ).toEqual({
      selectionVerified: false,
      engines: [
        { serviceId: "regol-server", url: "http://openmapx-regol-server:8080" },
        { serviceId: "overpass", url: "http://openmapx-overpass:80" },
      ],
      allowPublicOverpass: false,
    });
    expect(
      parseOsmQueryEngineSeed({
        OPENMAPX_OSM_QUERY_ENGINES: "bad/url:80,valid:0,valid:65536,valid:80",
      }),
    ).toEqual([{ serviceId: "valid", port: 80 }]);
  });
  it("unset or empty seed has no engines", () => {
    expect(getOsmQueryEngineState({}).engines).toEqual([]);
    expect(getOsmQueryEngineState({ OPENMAPX_OSM_QUERY_ENGINES: "" }).engines).toEqual([]);
  });
  it("set state overrides the seed and null restores seed mode", () => {
    const state = {
      selectionVerified: true,
      engines: [{ serviceId: "custom", url: "http://custom" }],
      allowPublicOverpass: true,
    };
    enablePublicOverpassPolicy();
    setOsmQueryEngineState(state);
    expect(getOsmQueryEngineState({})).toEqual(state);
    setOsmQueryEngineState(null);
    expect(getOsmQueryEngineState({}).engines).toEqual([]);
  });
  it("stateFor counts an unloaded id only when the seed lists it and it is applied", () => {
    const env = { OPENMAPX_OSM_QUERY_ENGINES: "unloaded:1234,not-applied:80" };
    const state = osmQueryEngineStateFor(
      [engine("overpass")],
      new Set(["overpass", "unloaded", "missing"]),
      { selectionVerified: true, primaryEngine: "auto", allowPublicOverpass: true },
      env,
    );
    expect(state.engines.map((e) => e.serviceId)).toEqual(["overpass", "unloaded"]);
    expect(state.allowPublicOverpass).toBe(true);
    const untrusted = engine("unloaded");
    untrusted.isBuiltIn = false;
    expect(
      osmQueryEngineStateFor(
        [untrusted],
        new Set(["unloaded"]),
        { selectionVerified: true, primaryEngine: "auto", allowPublicOverpass: false },
        env,
      ).engines,
    ).toEqual([]);
  });
  it("resolvePlatformEndpoint returns the first engine as service and ignores selfHostedUrl", () => {
    setOsmQueryEngineState({
      selectionVerified: true,
      engines: [{ serviceId: "regol-server", url: "http://openmapx-regol-server:8080" }],
      allowPublicOverpass: false,
    });
    expect(resolvePlatformEndpoint("overpass", { selfHostedUrl: "http://stale" }, {})).toEqual({
      url: "http://openmapx-regol-server:8080",
      source: "service",
    });
    setOsmQueryEngineState({ selectionVerified: true, engines: [], allowPublicOverpass: false });
    expect(resolvePlatformEndpoint("overpass", { selfHostedUrl: "http://stale" }, {})).toBeNull();
  });
});
