import type {
  AdminExtensionCatalogEntry,
  AdminInstalledExtension,
} from "@openmapx/core/api-contracts";
export const rating = {
  score: 4,
  grants: [],
  hostPorts: 1,
  secretCount: 2,
  deploymentVariables: ["APP_MODE"],
  factors: ["Publishes a host port"],
};
export function catalogEntry(
  overrides: Partial<AdminExtensionCatalogEntry> = {},
): AdminExtensionCatalogEntry {
  return {
    id: "demo",
    name: "Demo extension",
    trust: "verified",
    components: { services: 1, integrations: 1 },
    compatible: true,
    platformVersion: "1",
    installed: false,
    installedVersion: null,
    installedCritical: null,
    hasUpdate: false,
    removed: null,
    critical: null,
    prereleaseAvailable: false,
    status: "verified",
    prerelease: false,
    showPrereleases: false,
    changelog: null,
    ...overrides,
  };
}
export function installed(
  overrides: Partial<AdminInstalledExtension> = {},
): AdminInstalledExtension {
  return {
    id: "demo",
    name: "Demo extension",
    sourceTrust: "community",
    installedVersion: "1",
    sourceUrl: null,
    installedAt: "2026-10-21T10:00:00.000Z",
    updatedAt: "2026-10-21T10:00:00.000Z",
    components: [
      { kind: "service", componentId: "service-demo", enabled: true, securityRating: rating },
    ],
    hasUpdate: true,
    latestVersion: "2",
    critical: null,
    enabled: true,
    incompatible: false,
    disabledReason: null,
    advisoryKey: null,
    pendingErasures: 0,
    showPrereleases: false,
    prereleaseAvailable: false,
    changelog: null,
    hasSettings: false,
    ...overrides,
  };
}
export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}
