import {
  type ComponentRequirement,
  type HostPlatformVersions,
  type Incompatibility,
  incompatibleRequirements,
} from "@openmapx/extension-contracts/platform";
import { getIntegration } from "../integration-host";
import { readCommunityServices } from "./community-service-inventory";
import { installedExtensionManifests, installedExtensionRecord } from "./extension-state";

/**
 * Why this release cannot run an installed integration, or null when it can.
 * Passed as it is to the integration loader's compatibility resolver. The web
 * protocol is compared only for an integration that ships web code; one that
 * states no protocol needs one this release cannot satisfy.
 */
export function integrationIncompatibility(manifest: IntegrationProtocols): Incompatibility | null {
  return incompatibleRequirements([integrationRequirement(manifest)])[0] ?? null;
}

interface IntegrationProtocols {
  id: string;
  platform?: string;
  webPlatform?: string;
  frontend?: { entry?: string };
}

function integrationRequirement(manifest: IntegrationProtocols): ComponentRequirement {
  return {
    kind: "integration",
    id: manifest.id,
    platform: manifest.platform ?? "",
    ...(manifest.frontend?.entry ? { webPlatform: manifest.webPlatform ?? "" } : {}),
  };
}

/**
 * What an extension's own `extension.json` requires: its `platform`, and its
 * `webPlatform` only when it declares one. A manifest that states no platform
 * requires one no release provides.
 */
export function extensionManifestRequirement(id: string, manifest: unknown): ComponentRequirement {
  const declared =
    manifest && typeof manifest === "object" ? (manifest as Record<string, unknown>) : {};
  return {
    kind: "extension",
    id,
    platform: typeof declared.platform === "string" ? declared.platform : "",
    ...(typeof declared.webPlatform === "string" ? { webPlatform: declared.webPlatform } : {}),
  };
}

/**
 * What the extension and each of its components require, from what this
 * release holds for them:
 * - the extension: its stored `extension.json`;
 * - a service: the `platform` of the manifest the operations agent loaded, the
 *   `platform` a set-aside repository's manifest requires, or "" when this
 *   release's manifest rules refuse it (never met, so always incompatible);
 * - an integration: the manifest the integration loader holds, also for one it
 *   left out as disabled or incompatible, with `webPlatform` only when the
 *   integration ships web code.
 * A component this release holds nothing for is left out; enabling it then
 * fails where it is selected or loaded.
 */
export async function extensionRequirements(extensionId: string): Promise<ComponentRequirement[]> {
  const extension = await installedExtensionRecord(extensionId);
  if (!extension) return [];
  const requirements: ComponentRequirement[] = [
    extensionManifestRequirement(extensionId, extension.manifest),
  ];
  const serviceIds = extension.components
    .filter((component) => component.kind === "service")
    .map((component) => component.componentId);
  if (serviceIds.length > 0) {
    const community = await readCommunityServices();
    for (const id of serviceIds) {
      const loaded = community.services.find((service) => service.manifest.id === id);
      const setAside = community.incompatible.find((service) => service.serviceId === id);
      if (loaded) {
        const platform = (loaded.manifest as { platform?: unknown }).platform;
        requirements.push({
          kind: "service",
          id,
          platform: typeof platform === "string" ? platform : "",
        });
      } else if (setAside) {
        requirements.push({
          kind: "service",
          id,
          platform: setAside.reason === "platform" ? setAside.requiredPlatform : "",
        });
      }
    }
  }
  for (const component of extension.components) {
    if (component.kind !== "integration") continue;
    const manifest = getIntegration(component.componentId)?.manifest as
      | Omit<IntegrationProtocols, "id">
      | undefined;
    if (manifest)
      requirements.push(integrationRequirement({ ...manifest, id: component.componentId }));
  }
  return requirements;
}

/**
 * The installed extensions whose own manifest needs more than `protocols`, in
 * the shape the update check lists. The agent holds no extension manifest, so
 * it lists services and integrations only; this adds the rest, with the same
 * comparison the extension's own requirements get after the update.
 */
export async function extensionManifestIncompatibilities(protocols: HostPlatformVersions): Promise<
  Array<{
    extensionId: string;
    kind: "extension";
    id: string;
    reason: Incompatibility["reason"];
    required: string;
  }>
> {
  return (await installedExtensionManifests()).flatMap(({ id, manifest }) =>
    incompatibleRequirements([extensionManifestRequirement(id, manifest)], protocols).map(
      (entry) => ({
        extensionId: id,
        kind: "extension" as const,
        id,
        reason: entry.reason,
        required: entry.required,
      }),
    ),
  );
}
