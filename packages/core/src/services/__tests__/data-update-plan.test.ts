import { describe, expect, it } from "vitest";
import {
  appliedUpdateFacts,
  dataUpdateFactsSchema,
  selectDataUpdateSteps,
} from "../data-update-plan";
import { ServiceRegistry } from "../registry";
import { expandServiceSelection } from "../selection";

const facts = (enabled: string[], basemap = "build") =>
  dataUpdateFactsSchema.parse({
    version: 1,
    enabled,
    region: "europe/monaco",
    countries: ["DE"],
    basemap,
  });
describe("selected refresh", () => {
  it("uses the applied service closure and each real local consumer", async () => {
    const registry = new ServiceRegistry({ rootDir: process.cwd() });
    await registry.load();
    const select = (extra: string[], mode?: string) => {
      const selection = expandServiceSelection(registry.list(), ["api", "data-manager", ...extra], {
        externalProxyNetwork: null,
      });
      return selectDataUpdateSteps(facts(selection.enabledIdsOrdered, mode), {});
    };
    expect(select([])).toMatchObject({ steps: [], builds: [] });
    expect(select(["geors", "motis", "motis-staging", "valhalla", "tachyon"])).toMatchObject({
      steps: ["osm", "transit"],
      builds: [],
    });
    expect(select(["geors"])).toMatchObject({ steps: ["osm"], builds: [] });
    expect(select(["tileserver"], "openfreemap")).toMatchObject({ steps: ["fonts"], builds: [] });
    expect(select(["tileserver"])).toMatchObject({
      steps: ["osm", "fonts"],
      builds: ["tileserver"],
    });
    for (const id of ["otp", "pelias", "osrm"])
      expect(select([id])).toMatchObject({ steps: ["osm"], builds: [id] });
  });
  it("respects the configured MOTIS street input and rejects a different download", () => {
    const transit = appliedUpdateFacts(
      ["motis", "motis-staging"],
      "europe/germany",
      { TRANSITOUS_COUNTRIES: "de", MOTIS_REGION: "europe/monaco" },
      [],
    );
    expect(() => selectDataUpdateSteps(transit, {})).toThrow(/MOTIS/);
    expect(selectDataUpdateSteps(transit, { region: "europe/monaco" })).toMatchObject({
      region: "europe/monaco",
      steps: ["osm", "transit"],
    });
  });
  it("validates only the requested inputs, no implicit transit, countries or region", () => {
    const missing = { ...facts([]), region: null, countries: [] };
    expect(selectDataUpdateSteps(missing, {}).steps).toEqual([]);
    expect(() => selectDataUpdateSteps({ ...missing, enabled: ["osrm"] }, {})).toThrow(/region/i);
    expect(() =>
      selectDataUpdateSteps({ ...missing, enabled: ["motis"] }, { region: "europe/monaco" }),
    ).toThrow(/countr/i);
    expect(selectDataUpdateSteps(missing, { region: "europe/monaco" }).steps).toEqual(["osm"]);
    expect(selectDataUpdateSteps({ ...facts(["osrm"]), countries: [] }, {}).steps).toEqual(["osm"]);
  });
});
