import type {
  AdminServiceHealth,
  AdminServiceStatus,
  AdminServices,
} from "@openmapx/core/api-contracts";
import type { HostStatus } from "@openmapx/core/build-artifacts";
import { services as coreServices } from "@openmapx/core/server";
import { readServicesInspect } from "./host-services";
import { getServiceRegistry } from "./service-registry";

export async function readServiceInventory(): Promise<AdminServices> {
  return (await readServiceInventoryReading()).inventory;
}

/** The inventory and when the shared inspection it rests on was taken. */
export async function readServiceInventoryReading(): Promise<{
  inventory: AdminServices;
  at: number;
}> {
  const registered = getServiceRegistry().list();
  // A failed read preserves registry rows and unknown acquisition; never infer stopped.
  const read = await readServicesInspect();
  return { inventory: inventoryOf(registered, read.ok ? read.result : undefined), at: read.at };
}

function inventoryOf(
  registered: ReturnType<ReturnType<typeof getServiceRegistry>["list"]>,
  inspection: NonNullable<HostStatus["services"]> | undefined,
): AdminServices {
  const services = registered.map((service) => {
    const observed = inspection?.services.find((row) => row.serviceId === service.manifest.id);
    const status: AdminServiceStatus = !inspection
      ? "unknown"
      : !observed || observed.state === "stopped"
        ? "not-running"
        : observed.state;
    // A stopped or unverified container may still carry a health status, which
    // must not show.
    const health: AdminServiceHealth =
      observed && observed.state !== "stopped" && observed.state !== "unverified" && observed.health
        ? observed.health
        : "unknown";
    return {
      id: service.manifest.id,
      name: service.manifest.name,
      version: service.manifest.version,
      description: service.manifest.description,
      quality: service.manifest.quality,
      provides: coreServices.getProvidedCapabilityNames(service.manifest.provides),
      consumes: service.manifest.consumes ?? [],
      exposure: service.manifest.exposure,
      enabled: service.enabled,
      isBuiltIn: service.isBuiltIn,
      status,
      health,
      restartCount: observed?.restartCount ?? null,
      startedAt: observed?.startedAt ?? null,
      drift: observed?.drift ?? null,
    };
  });
  return {
    acquisition: inspection
      ? { state: "available", reason: null }
      : { state: "unavailable", reason: "ops_unavailable" },
    services,
    capabilityInventory: {
      recognized: [...coreServices.WELL_KNOWN_CAPABILITIES].sort(),
      unrecognized: [...new Set(services.flatMap((service) => service.provides))]
        .filter((capability) => !coreServices.WELL_KNOWN_CAPABILITIES.has(capability))
        .sort()
        .map((capability) => ({
          capability,
          serviceIds: services
            .filter((service) => service.provides.includes(capability))
            .map((service) => service.id)
            .sort(),
        })),
    },
    summary: {
      running: services.filter((s) => s.status === "running").length,
      stopped: services.filter(
        (s) => s.status !== "running" && s.status !== "unknown" && s.status !== "unverified",
      ).length,
      unverified: services.filter((s) => s.status === "unverified").length,
      unknown: services.filter((s) => s.status === "unknown").length,
      total: services.length,
    },
  };
}
