import {
  type ComponentRequirement,
  type HostPlatformVersions,
  type Incompatibility,
  incompatibleRequirements,
} from "@openmapx/extension-contracts/platform";
import { installedExtensionManifests } from "./extension-state";

/**
 * Why this release cannot run an installed integration, or null when it can.
 * Passed as it is to the integration loader's compatibility resolver. The web
 * protocol is compared only for an integration that ships web code; one that
 * states no protocol needs one this release cannot satisfy.
 */
export function integrationIncompatibility(manifest: {
  id: string;
  platform?: string;
  webPlatform?: string;
  frontend?: { entry?: string };
}): Incompatibility | null {
  return (
    incompatibleRequirements([
      {
        kind: "integration",
        id: manifest.id,
        platform: manifest.platform ?? "",
        ...(manifest.frontend?.entry ? { webPlatform: manifest.webPlatform ?? "" } : {}),
      },
    ])[0] ?? null
  );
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
