import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateManifest } from "@openmapx/integration-framework";
import { resolveLayerSelectorPreview } from "@openmapx/integration-framework/installer";
import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
// apps/api/src/services/__tests__ → repo root → integrations/
const INTEGRATIONS_DIR = resolve(__dirname, "../../../../../integrations");

function getIntegrationDirs(): string[] {
  if (!existsSync(INTEGRATIONS_DIR)) return [];
  return readdirSync(INTEGRATIONS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("_"))
    .map((e) => e.name);
}

describe("Integration manifests", () => {
  const integrationDirs = getIntegrationDirs();

  it("finds at least one integration", () => {
    expect(integrationDirs.length).toBeGreaterThan(0);
  });

  it.each(integrationDirs)("%s has a valid manifest and entry point", (dir) => {
    const directory = join(INTEGRATIONS_DIR, dir);
    const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
    expect(validateManifest(manifest, { firstParty: true }).errors).toEqual([]);
    expect(manifest.id).toBe(dir);

    if (manifest.frontend?.layerSelector) {
      expect(manifest.frontend.layerSelector.preview).toBe("preview.svg");
      expect(resolveLayerSelectorPreview(directory, manifest)).toMatch(/preview\.svg$/);
    }

    const entries = ["index.ts", "index.js", "map-layer.tsx", "panel.tsx"];
    expect(entries.some((file) => existsSync(join(directory, file)))).toBe(true);
  });
});
