import {
  type AdministrativeConfigurationReadContext,
  assertAdministrativeConfigurationRead,
} from "./administrative-configuration-context";
import { managedCapabilityTokens, managedComponentValues } from "./extension-settings";

/** Project declared extension secrets and capability tokens into the service render. */
export function resolveManagedServiceSecrets(
  serviceId: string,
  context: AdministrativeConfigurationReadContext,
): Record<string, string> {
  assertAdministrativeConfigurationRead(context);
  const manifest = context.services.find((service) => service.manifest.id === serviceId)?.manifest;
  const settings = context.extensionSettingRows ?? [];
  try {
    return {
      ...managedComponentValues(
        settings,
        `service:${serviceId}`,
        true,
        manifest?.configSchema ?? {},
      ),
      ...managedCapabilityTokens(settings, serviceId),
    };
  } catch {
    throw new Error("Configuration acquisition unavailable");
  }
}
