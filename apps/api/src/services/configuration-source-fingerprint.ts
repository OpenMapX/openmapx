import { services as coreServices } from "@openmapx/core/server";
import { resolveIntegrationConfigWithSourcesStrict } from "../integration-config";
import { apiKeyedDigest } from "./admin-job-digest";
import {
  type AdministrativeConfigurationReadContext,
  administrativeConfigurationFileObservations,
} from "./administrative-configuration-context";

/**
 * A keyed digest of every input a configuration change was prepared from. A
 * save compares it inside its transaction: any other change since the
 * preparation makes the save a conflict. It never leaves the process.
 */
export async function configurationSourceFingerprint(
  context: AdministrativeConfigurationReadContext,
): Promise<string> {
  const integrations = [];
  for (const integration of context.integrations)
    integrations.push({
      id: integration.id,
      config: await resolveIntegrationConfigWithSourcesStrict(
        integration.manifest,
        integration.directory,
        context,
      ),
    });
  return apiKeyedDigest("configuration-source", {
    services: context.services.map((service) => service.manifest),
    integrations,
    env: context.env,
    ...coreServices.savedOsmQuerySettings(context),
    files: administrativeConfigurationFileObservations(context),
    serviceRows: context.serviceRows,
    bindingRows: context.bindingRows,
    bindingRevisionRows: context.bindingRevisionRows,
    integrationRows: context.integrationRows,
    serviceSecretRows: context.serviceSecretRows,
    integrationSecretRows: context.integrationSecretRows,
  });
}
