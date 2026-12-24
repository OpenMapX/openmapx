import type { AdminIntegrationCredential } from "@openmapx/core/api-contracts";
import type { IntegrationManifest } from "@openmapx/integration-framework";
import { getSecretFields } from "../utils/validate-config-body";
import type { AdministrativeConfigurationReadContext } from "./administrative-configuration-context";

export function getIntegrationDisplayName(integration: {
  id: string;
  manifest: { name?: string };
  strings: Record<string, Record<string, unknown>>;
}): string {
  const name = integration.strings.en?.name;
  return typeof name === "string" ? name : (integration.manifest.name ?? integration.id);
}

interface CredentialOwner {
  id: string;
  directory: string;
  manifest: IntegrationManifest;
}

/** Values never leave this service. Stored-vault audit is independent of the winning layer. */
async function credentialView(
  integration: CredentialOwner,
  read: AdministrativeConfigurationReadContext,
) {
  const { integrationOwnershipSnapshot } = await import("./configuration-ownership-view");
  const snapshot = await integrationOwnershipSnapshot(integration.id, read),
    vault = read.integrationSecretRows.filter((row) => row.integrationId === integration.id),
    byKey = new Map(vault.map((row) => [row.key, row]));
  const credentials: AdminIntegrationCredential[] = getSecretFields(
    integration.manifest.configSchema,
  ).map((field) => {
    const stored = byKey.get(field.key),
      effective = snapshot.resolved[field.key];
    return {
      ...field,
      source:
        effective &&
        effective.value !== undefined &&
        effective.value !== null &&
        effective.value !== ""
          ? effective.source
          : "missing",
      ownership: snapshot.ownership[field.key],
      updatedAt: stored?.updatedAt.toISOString(),
      updatedBy: stored?.updatedByUserId ?? null,
    };
  });
  return { ...snapshot, credentials, storedSecrets: vault.length };
}

async function withConfigurationRead<T>(
  run: (read: AdministrativeConfigurationReadContext) => Promise<T>,
): Promise<T> {
  const { withAdministrativeConfigurationRead } = await import(
    "./administrative-configuration-writer-owner"
  );
  return withAdministrativeConfigurationRead({}, run);
}

export function inspectIntegrationCredentialView(integration: CredentialOwner) {
  return withConfigurationRead((read) => credentialView(integration, read));
}

/**
 * The credential state of several integrations by id, judged against one
 * configuration snapshot. Opening a snapshot reads every configuration table
 * and copies every manifest, so a list must not open one per integration.
 */
export function listIntegrationCredentials(integrations: readonly CredentialOwner[]) {
  return withConfigurationRead(async (read) => {
    const result = new Map<
      string,
      { credentials: AdminIntegrationCredential[]; storedSecrets: number }
    >();
    for (const integration of integrations) {
      const { credentials, storedSecrets } = await credentialView(integration, read);
      result.set(integration.id, { credentials, storedSecrets });
    }
    return result;
  });
}

export async function latestIntegrationApplication(integrationId: string) {
  const [{ db }, { adminJob }, { sql, desc }, { integrationApplyReceiptSchema }] =
    await Promise.all([
      import("../db"),
      import("../db/schema"),
      import("drizzle-orm"),
      import("@openmapx/core/api-contracts"),
    ]);
  const [last] = await db
    .select({ application: sql<unknown>`${adminJob.result}->'integrationApplication'` })
    .from(adminJob)
    .where(sql`${adminJob.result}->'integrationApplication'->>'integrationId'=${integrationId}`)
    .orderBy(desc(adminJob.createdAt), desc(adminJob.id))
    .limit(1);
  return last ? integrationApplyReceiptSchema.parse(last.application) : null;
}
