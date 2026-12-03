import {
  type Incompatibility,
  incompatibleRequirements,
} from "@openmapx/extension-contracts/platform";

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
