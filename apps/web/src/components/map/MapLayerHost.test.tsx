// @vitest-environment jsdom

import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { IntegrationRegistry } from "@openmapx/integration-framework";
import { IntegrationRegistryContext } from "@openmapx/integration-framework/react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MapLayerHost } from "./MapLayerHost";

vi.mock("@/extension-runtime/IntegrationSlot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/extension-runtime/IntegrationSlot")>()),
  IntegrationSlot: ({ integration }: { integration: IntegrationMetadata }) => (
    <div data-testid="layer-slot">{integration.id}</div>
  ),
}));

function layer(id: string, isBuiltIn: boolean): IntegrationMetadata {
  return {
    id,
    name: id,
    enabled: true,
    isBuiltIn,
    domains: ["map-overlay"],
    ...(isBuiltIn
      ? {}
      : { files: { digest: "b".repeat(64), webEntry: "dist/web/index.mjs", messageLocales: [] } }),
    frontend: { mapLayer: true, overlay: { id: "quakes" } },
  };
}

describe("MapLayerHost", () => {
  it("mounts no layer for an ignored owner", () => {
    const registry = new IntegrationRegistry([layer("acme-quakes", false), layer("quakes", true)]);
    render(
      <IntegrationRegistryContext.Provider value={registry}>
        <MapLayerHost />
      </IntegrationRegistryContext.Provider>,
    );
    expect(screen.getAllByTestId("layer-slot").map((slot) => slot.textContent)).toEqual(["quakes"]);
  });
});
