import { existsSync, readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoadedIntegrationMeta } from "../../types/integrationMeta";
import { createOverlayStore } from "../createOverlayStore";
import {
  getOverlayEntry,
  initOverlayRegistry,
  OVERLAY_REGISTRY,
  overlayIdOf,
  resolveOverlayOwners,
  toggleOverlay,
} from "../overlayRegistry";

const INTEGRATIONS_ROOT = new URL("../../../../../integrations/", import.meta.url);

function imagery(provider: "mapillary" | "panoramax"): LoadedIntegrationMeta {
  const id = `street-level-imagery-${provider}`;
  const manifest = JSON.parse(
    readFileSync(new URL(`${id}/manifest.json`, INTEGRATIONS_ROOT), "utf8"),
  ) as LoadedIntegrationMeta;
  return { ...manifest, name: id, enabled: true, isBuiltIn: true };
}

function claimant(id: string, overlayId: string, isBuiltIn: boolean): LoadedIntegrationMeta {
  return {
    id,
    name: id,
    enabled: true,
    isBuiltIn,
    domains: ["map-overlay"],
    frontend: { mapLayer: true, overlay: { id: overlayId } },
  };
}
const builtIn = (id: string, overlayId: string) => claimant(id, overlayId, true);
const installed = (id: string, overlayId: string) => claimant(id, overlayId, false);

/** Every built-in manifest with a frontend block, keyed by integration id. */
function builtInManifests(): Map<string, LoadedIntegrationMeta> {
  const manifests = new Map<string, LoadedIntegrationMeta>();
  for (const dir of readdirSync(INTEGRATIONS_ROOT)) {
    const path = new URL(`${dir}/manifest.json`, INTEGRATIONS_ROOT);
    if (dir.startsWith("_") || !existsSync(path)) continue;
    const manifest = JSON.parse(readFileSync(path, "utf8")) as LoadedIntegrationMeta;
    if (manifest.frontend) manifests.set(manifest.id, manifest);
  }
  return manifests;
}

function builtInOverlayIds(): Record<string, string> {
  const ids: Record<string, string> = {};
  for (const [id, manifest] of [...builtInManifests()].sort(([a], [b]) => a.localeCompare(b)))
    if (manifest.frontend?.overlay || manifest.frontend?.layerSelector)
      ids[id] = overlayIdOf(manifest);
  return ids;
}

/** The overlay ids the built-ins had while the id was derived from the integration id. */
const EXPECTED_OVERLAY_IDS: Record<string, string> = {
  "air-quality": "air-quality",
  "overlay-3d-buildings": "3d-buildings",
  "overlay-cycling": "cycling",
  "overlay-earthquakes": "earthquakes",
  "overlay-environment": "environment",
  "overlay-hiking": "hiking",
  "overlay-live-transit": "live-transit",
  "overlay-natural-events": "natural-events",
  "overlay-nautical": "nautical",
  "overlay-ourairports": "ourairports",
  "overlay-satellite": "satellite",
  "overlay-schematic-transit": "schematic-transit",
  "overlay-sun-time": "sun-time",
  "overlay-tool-measurement": "measurement",
  "overlay-tool-travel-time": "travel-time",
  "overlay-traffic-flow": "traffic-flow",
  "overlay-traffic-tomtom": "traffic",
  "overlay-transit": "transit",
  "overlay-weather": "weather",
  "overlay-weather-alerts": "weather-alerts",
  "overlay-wildfires": "wildfires",
  "overlay-winter-sports": "winter-sports",
  "road-conditions": "road-conditions",
  "street-level-imagery-mapillary": "street-level-imagery",
  "street-level-imagery-panoramax": "street-level-imagery",
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  initOverlayRegistry([]);
  vi.restoreAllMocks();
});

describe("overlay ids", () => {
  it("uses the manifest overlay id, then the integration id", () => {
    expect(
      overlayIdOf({ id: "overlay-earthquakes", frontend: { overlay: { id: "earthquakes" } } }),
    ).toBe("earthquakes");
    expect(overlayIdOf({ id: "acme-quakes", frontend: { overlay: {} } })).toBe("acme-quakes");
    expect(overlayIdOf({ id: "acme-quakes" })).toBe("acme-quakes");
  });

  it("keeps every built-in overlay id it had before", () => {
    expect(builtInOverlayIds()).toEqual(EXPECTED_OVERLAY_IDS);
  });

  it("keeps the measurement and travel-time tools as the only toolbar legends", () => {
    const toolbars = [...builtInManifests().values()]
      .filter((manifest) => manifest.frontend?.legendKind === "toolbar")
      .map((manifest) => manifest.id)
      .sort();
    expect(toolbars).toEqual(["overlay-tool-measurement", "overlay-tool-travel-time"]);
  });
});

describe("initOverlayRegistry metadata refresh", () => {
  it("removes an integration overlay when refreshed metadata no longer includes it", () => {
    const id = "metadata-refresh-test";
    createOverlayStore({ overlayId: id, extra: {} });
    initOverlayRegistry([
      {
        id: `overlay-${id}`,
        name: "Refresh test",
        enabled: true,
        isBuiltIn: true,
        domains: ["map-overlay"],
        frontend: { overlay: { id } },
      },
    ]);
    expect(getOverlayEntry(id)?.serviceId).toBe(`overlay-${id}`);

    initOverlayRegistry([]);

    expect(getOverlayEntry(id)).toBeUndefined();
  });

  it("keeps the first owner of one overlay id and logs the other", () => {
    const owners: LoadedIntegrationMeta[] = [
      {
        id: "air-quality",
        name: "Canonical air quality",
        enabled: true,
        isBuiltIn: true,
        domains: ["air-quality"],
        frontend: { overlay: {} },
      },
      {
        id: "overlay-air-quality",
        name: "Legacy OpenAQ",
        enabled: true,
        isBuiltIn: true,
        domains: ["air-quality"],
        frontend: { mapLayer: true, overlay: { id: "air-quality" } },
      },
    ];
    expect(() => initOverlayRegistry(owners)).not.toThrow();
    expect(getOverlayEntry("air-quality")?.serviceId).toBe("air-quality");
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      "[overlay] air-quality is already owned by air-quality; overlay-air-quality is ignored",
    );
  });

  it("logs a conflict once while it lasts across metadata refreshes", () => {
    const list = [builtIn("a", "x"), builtIn("b", "x")];
    initOverlayRegistry(list);
    initOverlayRegistry([...list]);
    expect(console.error).toHaveBeenCalledTimes(1);
  });
});

describe("two owners of one overlay id", () => {
  it("keeps the built-in owner in either input order", () => {
    for (const list of [
      [builtIn("a", "x"), installed("b", "x")],
      [installed("b", "x"), builtIn("a", "x")],
    ]) {
      const { owners, ignored } = resolveOverlayOwners(list);
      expect(owners.get("x")?.id).toBe("a");
      expect([...ignored]).toEqual(["b"]);
      expect(() => initOverlayRegistry(list)).not.toThrow();
      expect(getOverlayEntry("x")?.serviceId).toBe("a");
      expect(OVERLAY_REGISTRY.map((entry) => entry.serviceId)).toEqual(["a"]);
      initOverlayRegistry([]);
    }
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("already owned by a"));
    expect(console.error).toHaveBeenCalledTimes(2);
  });

  it("keeps the first of two installed owners and ignores an installed claim on a built-in id", () => {
    const first = resolveOverlayOwners([installed("b", "x"), installed("c", "x")]);
    expect(first.owners.get("x")?.id).toBe("b");
    expect([...first.ignored]).toEqual(["c"]);

    const earthquakes = { ...builtIn("overlay-earthquakes", "earthquakes") };
    const claim = installed("acme-quakes", "earthquakes");
    const resolved = resolveOverlayOwners([claim, earthquakes]);
    expect(resolved.owners.get("earthquakes")?.id).toBe("overlay-earthquakes");
    expect([...resolved.ignored]).toEqual(["acme-quakes"]);
  });

  it("does not ignore a sibling that shares the owner's map layer", () => {
    const { owners, ignored } = resolveOverlayOwners([imagery("mapillary"), imagery("panoramax")]);
    expect(owners.get("street-level-imagery")?.id).toBe("street-level-imagery-mapillary");
    expect([...ignored]).toEqual([]);
  });

  it("passes over disabled integrations and those without a frontend surface", () => {
    const disabled = { ...builtIn("a", "x"), enabled: false };
    const bare: LoadedIntegrationMeta = {
      ...builtIn("c", "x"),
      frontend: { searchCategory: { id: "c" } },
    };
    const { owners, ignored } = resolveOverlayOwners([disabled, bare, installed("b", "x")]);
    expect(owners.get("x")?.id).toBe("b");
    expect(ignored.size).toBe(0);
  });
});

describe("shared overlay ownership", () => {
  it.each([
    { first: "mapillary", second: "panoramax", owner: "street-level-imagery-mapillary" },
    { first: "panoramax", second: "mapillary", owner: "street-level-imagery-panoramax" },
  ] as const)("registers one imagery overlay with $first first", ({ first, second, owner }) => {
    initOverlayRegistry([imagery(first), imagery(second)]);

    expect(OVERLAY_REGISTRY.map((entry) => entry.id)).toEqual(["street-level-imagery"]);
    expect(getOverlayEntry("street-level-imagery")?.serviceId).toBe(owner);
    expect(getOverlayEntry("street-level-imagery")?.excludes).toEqual([
      "air-quality",
      "earthquakes",
      "wildfires",
      "winter-sports",
      "hiking",
    ]);
  });

  it("preserves one overlay's state while its enabled providers change", () => {
    createOverlayStore({ overlayId: "street-level-imagery", extra: {} });
    initOverlayRegistry([imagery("mapillary"), imagery("panoramax")]);
    toggleOverlay("street-level-imagery", { kind: "user" });
    const state = getOverlayEntry("street-level-imagery")?.getState();

    initOverlayRegistry([imagery("panoramax")]);
    expect(OVERLAY_REGISTRY).toHaveLength(1);
    expect(getOverlayEntry("street-level-imagery")?.serviceId).toBe(
      "street-level-imagery-panoramax",
    );
    expect(getOverlayEntry("street-level-imagery")?.getState()).toBe(state);
    expect(state?.panelOpen).toBe(true);
    expect(state?.layerVisible).toBe(true);

    initOverlayRegistry([imagery("panoramax"), imagery("mapillary")]);
    expect(OVERLAY_REGISTRY).toHaveLength(1);
    expect(getOverlayEntry("street-level-imagery")?.getState()).toBe(state);

    initOverlayRegistry([]);
    expect(getOverlayEntry("street-level-imagery")).toBeUndefined();
  });

  it.each([
    { first: undefined, second: "street-level-imagery" },
    { first: "street-level-imagery", second: undefined },
    { first: "street-level-imagery", second: "another-layer" },
    { first: "", second: "" },
  ])(
    "keeps the first of unshared or mismatched owners and logs: $first / $second",
    ({ first, second }) => {
      const a = imagery("mapillary");
      const b = imagery("panoramax");
      expect(() =>
        initOverlayRegistry([
          { ...a, frontend: { ...a.frontend, sharedMapLayer: first } },
          { ...b, frontend: { ...b.frontend, sharedMapLayer: second } },
        ]),
      ).not.toThrow();
      expect(OVERLAY_REGISTRY.map((entry) => entry.serviceId)).toEqual([
        "street-level-imagery-mapillary",
      ]);
      expect(console.error).toHaveBeenCalledWith(
        "[overlay] street-level-imagery is already owned by street-level-imagery-mapillary; street-level-imagery-panoramax is ignored",
      );
    },
  );

  it("keeps the first owner when a third competes after two legitimate shared owners", () => {
    const competing = imagery("panoramax");
    const list = [
      imagery("mapillary"),
      imagery("panoramax"),
      {
        ...competing,
        id: "street-level-imagery-other",
        frontend: { ...competing.frontend, sharedMapLayer: undefined },
      },
    ];
    expect(() => initOverlayRegistry(list)).not.toThrow();
    expect([...resolveOverlayOwners(list).ignored]).toEqual(["street-level-imagery-other"]);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("street-level-imagery-other"),
    );
  });

  it("ignores disabled competing owners", () => {
    const disabled = imagery("mapillary");
    initOverlayRegistry([
      {
        ...disabled,
        enabled: false,
        frontend: { ...disabled.frontend, sharedMapLayer: undefined },
      },
      imagery("panoramax"),
    ]);
    expect(OVERLAY_REGISTRY.map((entry) => entry.serviceId)).toEqual([
      "street-level-imagery-panoramax",
    ]);
    expect(console.error).not.toHaveBeenCalled();
  });
});
