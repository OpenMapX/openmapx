import { services } from "@openmapx/core/server";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { serviceSecret } from "../db/schema";
import {
  type AdministrativeConfigurationReadContext,
  assertAdministrativeConfigurationRead,
  warnIgnoredConfiguration,
} from "./administrative-configuration-context";
import {
  listExtensionSettingRows,
  managedCapabilityTokens,
  managedComponentValues,
} from "./extension-settings";
import { decrypt, secretAad } from "./secrets";

/** Read the authoritative vault snapshot for the operations agent, failing closed. */
export async function resolveServiceVaultSecretsStrict(
  serviceId: string,
  context?: AdministrativeConfigurationReadContext,
): Promise<Record<string, string>> {
  try {
    if (context) assertAdministrativeConfigurationRead(context);
    const rows = context
      ? context.serviceSecretRows.filter((row) => row.serviceId === serviceId)
      : await db.select().from(serviceSecret).where(eq(serviceSecret.serviceId, serviceId));
    const declaring = context?.services.find((service) => service.manifest.id === serviceId);
    const schema = declaring?.manifest.configSchema as Record<string, unknown> | undefined;
    const properties = (schema?.properties ?? schema ?? {}) as Record<
      string,
      Record<string, unknown>
    >;
    const provisioned = declaring ? services.provisionedSecretKeys(declaring) : [];
    const consumer =
      declaring?.isBuiltIn && Object.hasOwn(services.PLATFORM_CAPABILITY_CONSUMERS, serviceId);
    const result: Record<string, string> = {};
    const seen = new Set<string>();
    for (const row of rows) {
      if (!row.key || seen.has(row.key)) throw new Error("invalid or duplicate secret");
      seen.add(row.key);
      const value = decrypt(row, secretAad.serviceSecret(row.serviceId, row.key));
      if (
        context &&
        declaring &&
        properties[row.key]?.["x-openmapx-secret"] !== true &&
        !provisioned.includes(row.key) &&
        !(consumer && row.key.startsWith(services.CAPABILITY_SECRET_PREFIX))
      ) {
        warnIgnoredConfiguration(context, "service", serviceId, row.key);
        continue;
      }
      result[row.key] = value;
    }
    // Secrets extension settings manage, and the tokens of the providers a
    // platform consumer reads, overlay what the vault holds. Only secret
    // fields the service declares are overlaid: the render refuses any other
    // secret, and an outdated row must not block every apply.
    const settings = context
      ? (context.extensionSettingRows ?? [])
      : await listExtensionSettingRows();
    Object.assign(
      result,
      managedComponentValues(settings, `service:${serviceId}`, true, schema ?? {}),
      managedCapabilityTokens(settings, serviceId),
    );
    return result;
  } catch {
    throw new Error("Configuration acquisition unavailable");
  }
}
