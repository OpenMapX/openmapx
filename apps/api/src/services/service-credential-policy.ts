import { services as coreServices } from "@openmapx/core/server";
import type { ExtensionSettingRow } from "../db/schema";
import {
  DAWARICH_CREDENTIAL_MANAGED_CODE,
  DAWARICH_CREDENTIAL_MANAGED_ERROR,
  isProvisioningOwnedDawarichCredential,
} from "./dawarich/credential-policy.js";
import {
  EXTENSION_SETTING_MANAGED_CODE,
  managedCapabilityTokenFor,
  managedSettingFor,
  managedSettingTargets,
} from "./extension-settings";
import {
  isManagedTransitCredential,
  isPlatformProvisionedCredential,
  PLATFORM_CREDENTIAL_MANAGED_CODE,
  PLATFORM_CREDENTIAL_MANAGED_ERROR,
  TRANSIT_CREDENTIAL_MANAGED_CODE,
} from "./managed-service-credentials";

/** A platform-delivered provider token stays reserved even without a current binding. */
export async function credentialRefusal(
  service: coreServices.LoadedService,
  key: string,
  snapshot?: readonly ExtensionSettingRow[],
) {
  const id = service.manifest.id;
  if (isManagedTransitCredential(id, key))
    return {
      code: TRANSIT_CREDENTIAL_MANAGED_CODE,
      error: "Use the pinned transit feed credential workflow.",
    };
  if (isProvisioningOwnedDawarichCredential(id, key))
    return { code: DAWARICH_CREDENTIAL_MANAGED_CODE, error: DAWARICH_CREDENTIAL_MANAGED_ERROR };
  if (isPlatformProvisionedCredential(service, key))
    return { code: PLATFORM_CREDENTIAL_MANAGED_CODE, error: PLATFORM_CREDENTIAL_MANAGED_ERROR };
  const token = key.startsWith(coreServices.CAPABILITY_SECRET_PREFIX);
  // Preview must read the same installed targets as the transaction. The token
  // namespace remains reserved even when it has no binding in that snapshot.
  const managed = snapshot
    ? managedSettingTargets(snapshot).get(`service:${id}:${key}`)
    : token
      ? await managedCapabilityTokenFor(id, key)
      : await managedSettingFor(`service:${id}`, key);
  if (managed) return { code: EXTENSION_SETTING_MANAGED_CODE, ...managed };
  if (token)
    return {
      code: PLATFORM_CREDENTIAL_MANAGED_CODE,
      error:
        "The platform delivers this provider token from an extension's settings; it cannot be set or removed here.",
    };
  return null;
}
