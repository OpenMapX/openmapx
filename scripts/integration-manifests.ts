import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { IntegrationManifest } from "@openmapx/integration-framework";

export interface DiscoveredManifest {
  id: string;
  manifest: IntegrationManifest;
  dir: string;
}

/** Read authored manifests for the feed and legal gates. Schema validation runs separately. */
export function discoverIntegrationManifests(baseDir: string): DiscoveredManifest[] {
  if (!existsSync(baseDir)) return [];
  const out: DiscoveredManifest[] = [];
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith("_")) continue;
    const dir = join(baseDir, entry.name);
    const manifestPath = join(dir, "manifest.json");
    if (!existsSync(manifestPath)) continue;
    let manifest: IntegrationManifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as IntegrationManifest;
    } catch {
      continue; // invalid JSON is caught by other tooling, not this check
    }
    out.push({ id: manifest.id ?? entry.name, manifest, dir });
  }
  return out;
}
