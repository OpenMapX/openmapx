import { canonicalFeedCredentialMap } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { and, eq } from "drizzle-orm";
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
import { decrypt, encrypt, secretAad } from "./secrets";

// Vault storage for self-hosted *service* secrets (the container track). Mirrors
// the integration-secret functions in `./secrets`, reusing the same AES-256-GCM
// crypto primitives (no duplication) but keyed on `service_secret.service_id`.
// The render step decrypts these into mounted secret files; they are never
// placed in the container environment. See `resolveServiceVaultSecretsStrict`.

export async function setServiceSecret(
  serviceId: string,
  key: string,
  value: string,
  updatedBy?: string | null,
): Promise<void> {
  const sealed = encrypt(value, secretAad.serviceSecret(serviceId, key));
  await db
    .insert(serviceSecret)
    .values({ serviceId, key, ...sealed, updatedByUserId: updatedBy ?? null })
    .onConflictDoUpdate({
      target: [serviceSecret.serviceId, serviceSecret.key],
      set: { ...sealed, updatedAt: new Date(), updatedByUserId: updatedBy ?? null },
    });
}

/** Only an absent row means no secret. A failed read must never trigger rotation. */
export async function getServiceSecretStrict(
  serviceId: string,
  key: string,
): Promise<string | null> {
  const [row] = await db
    .select()
    .from(serviceSecret)
    .where(and(eq(serviceSecret.serviceId, serviceId), eq(serviceSecret.key, key)))
    .limit(1);
  if (!row) return null;
  return decrypt(row, secretAad.serviceSecret(serviceId, key));
}

export async function deleteServiceSecret(serviceId: string, key: string): Promise<void> {
  await db
    .delete(serviceSecret)
    .where(and(eq(serviceSecret.serviceId, serviceId), eq(serviceSecret.key, key)));
}

export async function listServiceSecrets(
  serviceId: string,
): Promise<Array<{ key: string; updatedAt: Date; updatedBy: string | null }>> {
  return db
    .select({
      key: serviceSecret.key,
      updatedAt: serviceSecret.updatedAt,
      updatedBy: serviceSecret.updatedByUserId,
    })
    .from(serviceSecret)
    .where(eq(serviceSecret.serviceId, serviceId));
}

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
      result[row.key] =
        serviceId === "data-manager" && row.key === "TRANSITOUS_API_KEYS"
          ? canonicalFeedCredentialMap(value)
          : value;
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
