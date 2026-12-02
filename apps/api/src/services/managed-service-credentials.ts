import { services as coreServices } from "@openmapx/core/server";
import { isProvisioningOwnedDawarichCredential } from "./dawarich/credential-policy";
export const PLATFORM_CREDENTIAL_MANAGED_CODE = "MANAGED_BY_PLATFORM" as const;
export const PLATFORM_CREDENTIAL_MANAGED_ERROR =
  "The platform provisions this database credential; it cannot be set or removed here.";
/** A connection string the platform writes for a database role the service's installation approved. */
export const isPlatformProvisionedCredential = (
  service: Parameters<typeof coreServices.provisionedSecretKeys>[0],
  key: string,
) => coreServices.provisionedSecretKeys(service).includes(key);
export const TRANSIT_CREDENTIAL_MANAGED_BY = "transit.credentials" as const;
export const TRANSIT_CREDENTIAL_MANAGED_CODE = "TRANSIT_CREDENTIALS_MANAGED" as const;
export const isManagedTransitCredential = (serviceId: string, key: string) =>
  serviceId === "data-manager" && key === "TRANSITOUS_API_KEYS";
export function managedServiceCredential(serviceId: string, key: string) {
  return isManagedTransitCredential(serviceId, key)
    ? TRANSIT_CREDENTIAL_MANAGED_BY
    : isProvisioningOwnedDawarichCredential(serviceId, key)
      ? ("dawarich-provisioning" as const)
      : undefined;
}
