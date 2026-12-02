// @vitest-environment jsdom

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

describe("purpose-based layer groups", () => {
  it("keeps each selectable detail once and exposes unknown integrations", () => {
    const ids = [
      "overlay-traffic-flow",
      "overlay-hiking",
      "overlay-weather",
      "street-level-imagery-mapillary",
      "street-level-imagery-panoramax",
      "overlay-new-detail",
    ];
    const registry = new IntegrationRegistry(
      ids.map((id) => ({
        id,
        name: id,
        enabled: true,
        domains: ["map-overlay"],
        isBuiltIn: false,
        frontend: { layerSelector: { group: "map-details" as const, labelKey: id } },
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
