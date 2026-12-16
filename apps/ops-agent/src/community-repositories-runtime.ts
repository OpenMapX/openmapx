import type { CommunityRepositoryStore } from "@openmapx/cli/community-repositories";
import type { OwnedServiceResolver } from "./owned-services";
import type { OpsRuntime } from "./runtime";

export function installCommunityRepositoryRuntime(
  runtime: OpsRuntime,
  store: CommunityRepositoryStore,
  owned: OwnedServiceResolver,
): void {
  runtime["serviceRepository.inspect"] = (operation, context) =>
    store.inspect(operation, context.signal);
  runtime["serviceRepository.publish"] = (operation, context) =>
    store.publish(operation, context.signal);
  runtime["serviceRepository.settle"] = (operation) => store.settle(operation);
  runtime["serviceRepository.remove"] = async (operation, context) => {
    const authority = await store.list();
    const ids = [
      ...authority.services
        .filter((service) => service.repository === operation.repository)
        .map((service) => {
          const id = service.manifest.id;
          if (typeof id !== "string") throw new Error("Repository service authority unavailable");
          return id;
        }),
      ...authority.incompatible
        .filter((service) => service.repository === operation.repository)
        .map((service) => service.serviceId),
    ];
    // The agent holds the lease on every registered service while this runs.
    return store.remove(operation, context.signal, owned, ids);
  };
  runtime["communityServices.inspect"] = (_operation, context) => store.list(owned, context.signal);
}
