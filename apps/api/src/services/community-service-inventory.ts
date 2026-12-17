import { lstatSync } from "node:fs";
import { join } from "node:path";
import { findRepoRoot, services } from "@openmapx/core/server";

export type CommunityServicesSnapshot = Awaited<ReturnType<typeof readCommunityServices>>;

/** Only recorded manifests whose bytes match the installed digest can supply services. */
export async function readCommunityServices(options: { signal?: AbortSignal } = {}) {
  options.signal?.throwIfAborted();
  const root = findRepoRoot();
  const community = services.agentStatePaths(join(root, "infra", "docker")).community;
  if (process.env.NODE_ENV === "production" && !lstatSync(community).isDirectory())
    throw new Error("Community service records unavailable");
  const recorded = services.loadRecordedCommunityState(root);
  const inventory = services.communityInventory(
    community,
    recorded.services.map((entry) => entry.service),
  );
  const incompatible = recorded.incompatible.flatMap(({ serviceIds, ...repository }) =>
    serviceIds.map((serviceId) => ({ ...repository, serviceId })),
  );
  return {
    ...inventory,
    incompatible,
    reportedServiceIds: [
      ...inventory.services.map(({ manifest }) => manifest.id),
      ...incompatible.map((entry) => entry.serviceId),
    ],
  };
}
