import type { ComponentRequirement } from "@openmapx/extension-contracts/platform";

/**
 * Installed extensions as both the operations agent's update check and the
 * API's reconciliation read them, with the requirements both must derive for
 * each service and integration. Each side builds its own input from this (the
 * agent's records on disk, the API's inventory answer and loaded manifests),
 * so a rule changed on one side only fails one of the two tests.
 *
 * A service whose repository this release's manifest rules refuse is left
 * out on purpose: the update check reports what the recorded manifest
 * declares, because the candidate's rules may accept it, while the
 * reconciliation treats it as never compatible.
 */
export const INSTALLED_COMPONENT_FIXTURE: {
  extensions: Array<{
    id: string;
    /** `platform` above this release's makes the agent set the repository aside. */
    services: Array<{ id: string; platform: string }>;
    integrations: Array<{ id: string; manifest: Record<string, unknown> }>;
  }>;
  expected: ComponentRequirement[];
} = {
  extensions: [
    {
      id: "maps",
      services: [{ id: "maps-tiles", platform: "1.0" }],
      integrations: [
        {
          id: "maps-overlay",
          manifest: { platform: "1.0", webPlatform: "1.0", frontend: { entry: "dist/web.mjs" } },
        },
        { id: "maps-legacy", manifest: { platform: "1.0", frontend: { entry: "web.mjs" } } },
        { id: "maps-server", manifest: { platform: "1.0", webPlatform: "3.0" } },
        { id: "maps-unversioned", manifest: {} },
      ],
    },
    {
      id: "later",
      services: [{ id: "later-svc", platform: "2.0" }],
      integrations: [],
    },
  ],
  expected: [
    { kind: "integration", id: "maps-legacy", platform: "1.0", webPlatform: "" },
    { kind: "integration", id: "maps-overlay", platform: "1.0", webPlatform: "1.0" },
    { kind: "integration", id: "maps-server", platform: "1.0" },
    { kind: "integration", id: "maps-unversioned", platform: "" },
    { kind: "service", id: "later-svc", platform: "2.0" },
    { kind: "service", id: "maps-tiles", platform: "1.0" },
  ],
};

/** Orders requirements by kind and id, so both sides compare as sets. */
export function sortedRequirements(
  requirements: readonly ComponentRequirement[],
): ComponentRequirement[] {
  return [...requirements].sort(
    (left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id),
  );
}
