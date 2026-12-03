import { checkManifestSandbox, missingGrants } from "@openmapx/extension-contracts/service";
import { RELEASE_BUILT_IN_SERVICE_IDS } from "./release-authority-inventory";
import type { LoadedService } from "./types";

export {
  COMMUNITY_SAFE_CAPS,
  checkManifestSandbox,
  deriveGrants,
  describeGrants,
  hostPathProblems,
  isComposeVarReference,
  missingGrants,
} from "@openmapx/extension-contracts/service";

/**
 * Cross-service and on-disk rules that need the whole registry and a real
 * filesystem. Throws on violation. Called by the renderer, which is the last
 * gate before a compose file is written.
 */
export function assertRenderSandbox(service: LoadedService, allServices: LoadedService[]): void {
  const staticErrors = checkManifestSandbox(service.manifest, {
    firstParty: service.isBuiltIn,
  });
  if (staticErrors.length) {
    throw new Error(
      `Service "${service.manifest.id}" failed sandbox validation: ${staticErrors.join("; ")}`,
    );
  }

  if (service.isBuiltIn) return;

  // Compose keys services by id, so a community service under a built-in's id
  // would replace it, container name and networks included.
  if (
    (RELEASE_BUILT_IN_SERVICE_IDS as readonly string[]).includes(service.manifest.id) ||
    allServices.some((other) => other.isBuiltIn && other.manifest.id === service.manifest.id)
  ) {
    throw new Error(`Community service "${service.manifest.id}" has the id of a built-in service`);
  }

  // A service loaded without its extension record has approved nothing.
  const unapproved = missingGrants(service.manifest, service.extension?.approvedGrants ?? []);
  if (unapproved.length) {
    throw new Error(
      `Service "${service.manifest.id}" requests grants its installation did not approve: ${unapproved.join(", ")}`,
    );
  }
  // Community services come only from the agent's records, which always name
  // the extension; without it the service's volumes and networks would carry
  // no owner label, and removing the extension would never find them.
  if (!service.extension) {
    throw new Error(
      `Community service "${service.manifest.id}" has no extension record; only an installed extension renders a community service`,
    );
  }

  const taken = new Map<string, string>();
  for (const other of allServices) {
    if (other.manifest.id === service.manifest.id) continue;
    taken.set(other.manifest.id, `service "${other.manifest.id}"`);
    for (const alias of other.manifest.container.networkAliases ?? []) {
      taken.set(alias, `network alias on service "${other.manifest.id}"`);
    }
  }
  for (const alias of service.manifest.container.networkAliases ?? []) {
    if (alias === service.manifest.id) continue;
    const owner = taken.get(alias);
    if (owner) {
      throw new Error(
        `network alias "${alias}" on third-party service "${service.manifest.id}" collides with ${owner}`,
      );
    }
  }

  const otherVolumeNames = new Map<string, string>();
  for (const other of allServices) {
    if (other.manifest.id === service.manifest.id) continue;
    for (const volume of other.manifest.volumes ?? []) {
      otherVolumeNames.set(volume.name, other.manifest.id);
    }
  }
  for (const volume of service.manifest.volumes ?? []) {
    const owner = otherVolumeNames.get(volume.name);
    if (owner) {
      throw new Error(
        `volume "${volume.name}" on third-party service "${service.manifest.id}" is already declared by service "${owner}"`,
      );
    }
  }
}
