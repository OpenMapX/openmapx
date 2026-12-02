// @vitest-environment jsdom

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { IntegrationRegistry } from "@openmapx/integration-framework";
import { IntegrationRegistryContext } from "@openmapx/integration-framework/react";
import { render, renderHook } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";

import { describe, expect, it } from "vitest";
import { EnvProvider } from "@/integration-api/runtime/EnvProvider";
import type { ClientEnv } from "@/integration-api/runtime/env";

import { useLayerSelectorConfig } from "./useLayerSelectorConfig";

const env: ClientEnv = {
  apiUrl: "",
  mapStyleUrl: "",
  tilesUrl: "",
  styleProvider: "openmapx",
  trafficTileUrlTemplate: "",
  cyclOsmTileUrlTemplate: "",
  terrainDemTilejsonUrl: "",
  terrainDemTileUrlTemplate: "",
  terrainDemEncoding: "mapbox",
  terrainContourMode: "vector",
  terrainContourTilejsonUrl: "",
  terrainAttributionName: "© MapTiler",
  terrainAttributionUrl: "https://www.maptiler.com/copyright/",
  martinBaseUrl: "",
  streetDetailTilesUrl: "",
};

function getPreview(preview: string | null | undefined): ReactNode {
  const integration = {
    id: "street-level-imagery-mapillary",
    name: "Community preview",
    enabled: true,
    domains: ["map-overlay"],
    isBuiltIn: false,
    frontend: {
      layerSelector: {
        group: "map-details" as const,
        labelKey: "streetLevel",
        ...(preview === undefined ? {} : { preview }),
      },
    },
  };
  const registry = new IntegrationRegistry([integration]);
  return renderHook(() => useLayerSelectorConfig(), { wrapper: withRegistry(registry) }).result
    .current.mapDetails[0]?.preview;
}

function withRegistry(registry: IntegrationRegistry, messages: Record<string, unknown> = {}) {
  return ({ children }: { children: ReactNode }) => (
    <NextIntlClientProvider locale="en" messages={messages}>
      <IntegrationRegistryContext.Provider value={registry}>
        {children}
      </IntegrationRegistryContext.Provider>
    </NextIntlClientProvider>
  );
}

describe("useLayerSelectorConfig previews", () => {
  it("uses a declared preview with the original integration ID, not its overlay alias", () => {
    const preview = getPreview("preview.svg");
    const { container } = render(<EnvProvider config={env}>{preview}</EnvProvider>);
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/api/integrations/street-level-imagery-mapillary/preview",
    );
  });

  it("uses the generic placeholder when preview is omitted", () => {
    const preview = getPreview(undefined);
    const { container } = render(<EnvProvider config={env}>{preview}</EnvProvider>);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
  });

  it("uses the generic placeholder when preview is null", () => {
    const preview = getPreview(null);
    const { container } = render(<EnvProvider config={env}>{preview}</EnvProvider>);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
  });
});

// jsdom replaces the global URL, which fileURLToPath refuses; resolve the path instead.
const INTEGRATIONS = resolve(fileURLToPath(import.meta.url), "../../../../../../../integrations");

function readBuiltIns(): IntegrationMetadata[] {
  const manifestOf = (dir: string) => join(INTEGRATIONS, dir, "manifest.json");
  return readdirSync(INTEGRATIONS)
    .filter((dir) => !dir.startsWith("_") && existsSync(manifestOf(dir)))
    .map((dir) => JSON.parse(readFileSync(manifestOf(dir), "utf8")) as IntegrationMetadata)
    .filter((manifest) => manifest.frontend?.layerSelector)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((manifest) => ({ ...manifest, name: manifest.id, enabled: true, isBuiltIn: true }));
}

describe("purpose-based layer groups", () => {
  it("groups a layer by its manifest section", () => {
    const detail = (id: string, overlayId: string, section?: "transport" | "outdoors") => ({
      id,
      name: id,
      enabled: true,
      domains: ["map-overlay"],
      isBuiltIn: false,
      frontend: {
        layerSelector: {
          group: "map-details" as const,
          labelKey: id,
          ...(section ? { section } : {}),
        },
        overlay: { id: overlayId },
      },
    });
    const registry = new IntegrationRegistry([
      detail("acme-traffic", "acme-traffic", "transport"),
      detail("acme-trails", "trails", "outdoors"),
      detail("acme-misc", "acme-misc"),
    ]);
    const { result } = renderHook(() => useLayerSelectorConfig(), {
      wrapper: withRegistry(registry),
    });
    expect(
      result.current.detailGroups.map(({ id, entries }) => [
        id,
        entries.map((entry) => entry.overlayId),
      ]),
    ).toEqual([
      ["transport", ["acme-traffic"]],
      ["outdoors", ["trails"]],
      ["otherDetails", ["acme-misc"]],
    ]);
  });

  it("keeps every built-in layer in the group and section it had before", () => {
    const registry = new IntegrationRegistry(readBuiltIns());
    const { result } = renderHook(() => useLayerSelectorConfig(), {
      wrapper: withRegistry(registry),
    });
    expect(
      result.current.detailGroups.map(({ id, entries }) => [
        id,
        entries.map((entry) => entry.overlayId),
      ]),
    ).toEqual([
      [
        "transport",
        [
          "cycling",
          "live-transit",
          "nautical",
          "ourairports",
          "schematic-transit",
          "traffic-flow",
          "traffic",
          "transit",
          "road-conditions",
        ],
      ],
      [
        "outdoors",
        ["3d-buildings", "hiking", "satellite", "winter-sports", "street-level-imagery"],
      ],
      [
        "weatherEnvironment",
        [
          "air-quality",
          "earthquakes",
          "environment",
          "natural-events",
          "sun-time",
          "weather",
          "weather-alerts",
          "wildfires",
        ],
      ],
    ]);
    expect(result.current.mapTools.map((entry) => entry.overlayId)).toEqual([
      "measurement",
      "travel-time",
    ]);
  });

  it("gives no entry to an integration that lost its overlay id", () => {
    const entry = (id: string, isBuiltIn: boolean) => ({
      id,
      name: id,
      enabled: true,
      domains: ["map-overlay"],
      isBuiltIn,
      frontend: {
        layerSelector: { group: "map-details" as const, labelKey: id },
        overlay: { id: "quakes" },
      },
    });
    const registry = new IntegrationRegistry([entry("acme-quakes", false), entry("quakes", true)]);
    const { result } = renderHook(() => useLayerSelectorConfig(), {
      wrapper: withRegistry(registry),
    });
    expect(result.current.mapDetails.map((detail) => detail.serviceId)).toEqual(["quakes"]);
  });

  it("keeps each selectable detail once and exposes unknown integrations", () => {
    type Section = "transport" | "outdoors" | "weatherEnvironment";
    const details: Array<[string, string, Section?]> = [
      ["overlay-traffic-flow", "traffic-flow", "transport"],
      ["overlay-hiking", "hiking", "outdoors"],
      ["overlay-weather", "weather", "weatherEnvironment"],
      ["street-level-imagery-mapillary", "street-level-imagery", "outdoors"],
      ["street-level-imagery-panoramax", "street-level-imagery", "outdoors"],
      ["overlay-new-detail", "new-detail"],
    ];
    const registry = new IntegrationRegistry(
      details.map(([id, overlayId, section]) => ({
        id,
        name: id,
        enabled: true,
        domains: ["map-overlay"],
        isBuiltIn: false,
        frontend: {
          sharedMapLayer: overlayId === "street-level-imagery" ? overlayId : undefined,
          layerSelector: { group: "map-details" as const, labelKey: id, section },
          overlay: { id: overlayId },
        },
      })),
    );
    const { result } = renderHook(() => useLayerSelectorConfig(), {
      wrapper: withRegistry(registry),
    });
    expect(
      result.current.detailGroups.map(({ id, entries }) => [
        id,
        entries.map((entry) => entry.overlayId),
      ]),
    ).toEqual([
      ["transport", ["traffic-flow"]],
      ["outdoors", ["hiking", "street-level-imagery"]],
      ["weatherEnvironment", ["weather"]],
      ["otherDetails", ["new-detail"]],
    ]);
    expect(result.current.mapDetails.map((entry) => entry.overlayId)).toEqual([
      "traffic-flow",
      "hiking",
      "weather",
      "street-level-imagery",
      "new-detail",
    ]);
  });
});

describe("layer labels", () => {
  it("resolves each label from the integration, then the host, then the name", () => {
    const detail = (id: string, name: string, labelKey: string) => ({
      id,
      name,
      enabled: true,
      domains: ["map-overlay"],
      isBuiltIn: id !== "acme-quakes",
      frontend: { layerSelector: { group: "map-details" as const, labelKey } },
    });
    const registry = new IntegrationRegistry([
      detail("acme-quakes", "Acme quakes", "quakes"),
      detail("overlay-hiking", "Hiking", "hiking"),
      detail("overlay-new-detail", "New detail", "newDetail"),
    ]);
    const messages = {
      layers: { quakes: "Host quakes", hiking: "Hiking trails" },
      integrations: { "acme-quakes": { quakes: "Earthquakes" } },
    };
    const { result } = renderHook(() => useLayerSelectorConfig(), {
      wrapper: withRegistry(registry, messages),
    });
    expect(result.current.mapDetails.map((entry) => entry.label)).toEqual([
      "Earthquakes",
      "Hiking trails",
      "New detail",
    ]);
  });
});
