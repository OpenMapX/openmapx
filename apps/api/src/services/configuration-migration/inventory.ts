/** Safe portable projection. Strict acquisition never falls back to defaults after an error. */
import type { ConfigurationOwnership } from "@openmapx/core/api-contracts";
import { isPlatformOrderedCapability } from "@openmapx/core/utils/platform-endpoints";
import type {
  ConfigurationMigrationDocument,
  MigrationPrerequisite,
} from "../../../../../packages/core/src/api/contracts/integration-admin/configuration-migration";
import { configurationMigrationInventorySchema } from "../../../../../packages/core/src/api/contracts/integration-admin/configuration-migration";
import { db } from "../../db";
import { systemSetting } from "../../db/schema";
import { withAdministrativeConfigurationRead } from "../administrative-configuration-writer-owner";
import {
  integrationOwnershipSnapshot,
  projectFieldOwnership,
} from "../configuration-ownership-view";
import {
  isSetInEnvironment,
  matchesDeclaredType,
  SETTING_DEFS,
  storedSecretSettingKeys,
} from "../settings";
import { standaloneInventory } from "../standalone-integrations/ownership";

export async function configurationMigrationInventory() {
  const installations = await standaloneInventory();
  return withAdministrativeConfigurationRead({}, async (read) => {
    const document: ConfigurationMigrationDocument = {
      format: "openmapx-configuration",
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: {},
      integrations: [],
      bindings: (read.bindingRows ?? [])
        .filter(({ capability }) => !isPlatformOrderedCapability(capability))
        .map(({ integrationId, capability, serviceId }) => ({
          integrationId,
          capability,
          serviceId,
        })),
      // Admin lists damaged and unfinished entries for diagnosis. They must
      // not become installation prerequisites on the destination.
      installations: installations.entries
        .filter(
          (entry) =>
            entry.denialReason === null &&
            (entry.ownership === "standalone" || entry.ownership === "extension"),
        )
        .map((entry) => ({
          ...entry,
          version:
            entry.version ??
            read.integrations.find((item) => item.id === entry.integrationId)?.manifest.version ??
            null,
        })),
      prerequisites: [],
    };
    const fields: Array<{
      scope: MigrationPrerequisite["scope"];
      id: string;
      key: string;
      ownership: ConfigurationOwnership;
      included: boolean;
    }> = [];
    const add = (
      scope: MigrationPrerequisite["scope"],
      id: string,
      ownership: Record<string, ConfigurationOwnership>,
      portable = true,
    ) => {
      for (const [key, value] of Object.entries(ownership)) {
        const { envVar: _envVar, ...safe } = value;
        fields.push({
          scope,
          id,
          key,
          ownership: safe,
          included: portable && !value.secret && value.source === "database" && value.writable,
        });
        if (value.secret || ["env", "config.json"].includes(value.source))
          document.prerequisites.push({
            scope,
            id,
            key,
            source: value.source,
            reason: value.secret ? "credential_required" : "host_owned",
          });
      }
    };
    for (const integration of read.integrations) {
      const snapshot = await integrationOwnershipSnapshot(integration.id, read),
        row = read.integrationRows.find((r) => r.integrationId === integration.id),
        config: Record<string, never> = {};
      add("integration", integration.id, snapshot.ownership);
      for (const [key, ownership] of Object.entries(snapshot.ownership))
        if (
          !ownership.secret &&
          ownership.source === "database" &&
          ownership.writable &&
          row &&
          Object.hasOwn(row.config, key)
        )
          config[key] = row.config[key] as never;
      if (Object.keys(config).length)
        document.integrations.push({ integrationId: integration.id, config });
    }
    const rows = await db.select().from(systemSetting);
    const storedSecrets = await storedSecretSettingKeys();
    for (const def of SETTING_DEFS) {
      // A secret setting's value lives only in `system_secret` and is never read here.
      const row = def.secret ? undefined : rows.find((r) => r.key === def.key);
      const stored = def.secret ? storedSecrets.has(def.key) : row !== undefined;
      const host = def.envOnly || isSetInEnvironment(def, read.env);
      const ownership = projectFieldOwnership({
        source: host ? "env" : stored ? "database" : "default",
        secret: !!def.secret,
      });
      // Only a fresh review on the destination can lift its local veto.
      const portable =
        def.key !== "dataUse.approvedSources" &&
        def.key !== "dataUse.remoteBindings" &&
        (def.key !== "dataUse.localQueriesOnly" || row?.value !== false);
      add("account", "settings", { [def.key]: ownership }, portable);
      if (portable && !host && row) {
        if (!matchesDeclaredType(def, row.value)) throw Error("Invalid declared setting");
        document.settings[def.key] = row.value as never;
      }
      if (def.secret)
        document.prerequisites.push({
          scope: "account",
          id: "settings",
          key: def.key,
          source: ownership.source,
          reason: "protected_bootstrap",
        });
    }
    return configurationMigrationInventorySchema.parse({ document, fields });
  });
}
