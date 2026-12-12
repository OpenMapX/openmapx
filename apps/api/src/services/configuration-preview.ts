import type { ConfigurationSourcesInspection } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { resolveIntegrationConfigWithSourcesStrict } from "../integration-config";
import type { AdministrativeConfigurationReadContext } from "./administrative-configuration-writer";
import { guaranteed } from "./configuration-candidate";
import type { Overlay } from "./configuration-overlay";
import {
  ConfigurationSourceOwned,
  IntegrationConfigurationConflict,
  integrationOwnershipSnapshot,
  projectFieldOwnership,
} from "./configuration-ownership-view";
import { encrypt, secretAad } from "./secrets";
import { resolveServiceConfigWithSourcesStrict } from "./service-config-resolver";
import { credentialRefusal } from "./service-credential-policy";

function fieldDefinition(schema: Record<string, unknown> | undefined, key: string) {
  const fields = (schema?.properties ?? schema ?? {}) as Record<string, Record<string, unknown>>;
  return Object.hasOwn(fields, key) ? fields[key] : undefined;
}
export async function mergeOverlay(
  context: AdministrativeConfigurationReadContext,
  overlay: Overlay,
  source?: ConfigurationSourcesInspection,
) {
  const rows = {
    services: context.services,
    integrations: context.integrations,
    env: context.env,
    ...coreServices.savedOsmQuerySettings(context),
    bindingRows: context.bindingRows,
    bindingRevisionRows: context.bindingRevisionRows,
    integrationBindingSnapshot: Object.fromEntries(
      [...new Set((context.bindingRows ?? []).map((row) => row.integrationId))].map((id) => [
        id,
        Object.fromEntries(
          (context.bindingRows ?? [])
            .filter((row) => row.integrationId === id)
            .map((row) => [row.capability, row.serviceId]),
        ),
      ]),
    ),
    serviceRows: structuredClone([...context.serviceRows]),
    integrationRows: structuredClone([...context.integrationRows]),
    serviceSecretRows: structuredClone([...context.serviceSecretRows]),
    integrationSecretRows: structuredClone([...context.integrationSecretRows]),
    // An overlay never changes extension settings; the preview projects them as they are.
    ...(context.extensionSettingRows ? { extensionSettingRows: context.extensionSettingRows } : {}),
  };
  const now = new Date();
  for (const change of overlay.changes) {
    if (change.kind === "integration-binding") {
      const bindings = rows.integrationBindingSnapshot[change.integrationId] ?? {};
      if (change.serviceId) bindings[change.capability] = change.serviceId;
      else delete bindings[change.capability];
      rows.integrationBindingSnapshot[change.integrationId] = bindings;
      continue;
    }
    if (change.kind === "platform" || change.kind === "selection") continue;
    const service =
      "serviceId" in change
        ? context.services.find((service) => service.manifest.id === change.serviceId)
        : undefined;
    const integration =
      "integrationId" in change
        ? context.integrations.find((integration) => integration.id === change.integrationId)
        : undefined;
    const manifest = service?.manifest ?? integration?.manifest;
    if (!manifest) throw Error("Unknown configuration target");
    const resolved = service
      ? await resolveServiceConfigWithSourcesStrict(
          {
            id: service.manifest.id,
            configSchema: service.manifest.configSchema,
            containerEnv: service.manifest.container.environment,
            containerMemory: service.manifest.container.memory,
            isBuiltIn: service.isBuiltIn,
          },
          context,
        )
      : await resolveIntegrationConfigWithSourcesStrict(
          guaranteed(integration, "integration").manifest,
          guaranteed(integration, "integration").directory,
          context,
        );
    if (
      change.kind === "integration-secret" &&
      change.expectedRevision &&
      (await integrationOwnershipSnapshot(change.integrationId, context)).revision !==
        change.expectedRevision
    )
      throw new IntegrationConfigurationConflict();
    const changedKeys =
      "set" in change ? [...Object.keys(change.set), ...change.unset] : [change.key];
    for (const key of changedKeys) {
      const definition =
        integration && key === "enabled"
          ? { type: "boolean" }
          : fieldDefinition(manifest.configSchema, key);
      // The vault still stores and decrypts retired fields even though strict
      // rendering omits them. Only an explicit delete can remove one. Check
      // this snapshot now and check current ownership again at commit.
      if (service && change.kind === "service-secret" && overlay.purpose === "service-secret") {
        if (
          !context.extensionSettingRows ||
          (await credentialRefusal(service, key, context.extensionSettingRows))
        )
          throw Error("Managed credential cannot be changed directly");
      }
      const retiredSecret =
        !definition &&
        service &&
        overlay.purpose === "service-secret" &&
        change.kind === "service-secret" &&
        change.action === "delete" &&
        context.serviceSecretRows.some(
          (row) =>
            row.serviceId === change.serviceId &&
            row.key === key &&
            row.ownerExtensionId === (service.extension?.id ?? null),
        );
      if (
        !retiredSecret &&
        (!definition ||
          definition.readOnly === true ||
          "key" in change !== (definition["x-openmapx-secret"] === true))
      )
        throw Error("Undeclared or immutable configuration field");
      const host =
        service &&
        source?.services
          .find((item) => item.serviceId === service.manifest.id)
          ?.fields.find((field) => field.key === key);
      if (host?.source === "host" || ["env", "config.json"].includes(resolved[key]?.source ?? ""))
        throw new ConfigurationSourceOwned(
          projectFieldOwnership({
            source:
              host?.source === "host" ? "env" : guaranteed(resolved[key], "field source").source,
            secret: "key" in change,
            envVar: host?.envVar,
          }),
        );
    }
    if (change.kind === "service-config") {
      let row = rows.serviceRows.find((row) => row.serviceId === change.serviceId);
      if (!row) {
        row = {
          serviceId: change.serviceId,
          config: {},
          createdAt: now,
          updatedAt: now,
          ownerExtensionId: null,
          schemaVersion: 1,
        };
        rows.serviceRows.push(row);
      }
      row.config = { ...row.config, ...change.set };
      for (const key of change.unset) delete row.config[key];
    } else if (change.kind === "integration-config") {
      let row = rows.integrationRows.find((row) => row.integrationId === change.integrationId);
      if (!row) {
        row = {
          integrationId: change.integrationId,
          config: {},
          createdAt: now,
          updatedAt: now,
          ownerExtensionId: null,
          schemaVersion: 1,
        };
        rows.integrationRows.push(row);
      }
      row.config = { ...row.config, ...change.set };
      for (const key of change.unset) delete row.config[key];
    } else if (change.kind === "service-secret") {
      rows.serviceSecretRows = rows.serviceSecretRows.filter(
        (row) => row.serviceId !== change.serviceId || row.key !== change.key,
      );
      if (change.action === "set")
        rows.serviceSecretRows.push({
          serviceId: change.serviceId,
          key: change.key,
          ...encrypt(change.value, secretAad.serviceSecret(change.serviceId, change.key)),
          createdAt: now,
          updatedAt: now,
          updatedByUserId: null,
          ownerExtensionId: null,
        });
    } else {
      rows.integrationSecretRows = rows.integrationSecretRows.filter(
        (row) => row.integrationId !== change.integrationId || row.key !== change.key,
      );
      if (change.action === "set")
        rows.integrationSecretRows.push({
          integrationId: change.integrationId,
          key: change.key,
          ...encrypt(change.value, secretAad.integrationSecret(change.integrationId, change.key)),
          createdAt: now,
          updatedAt: now,
          updatedByUserId: null,
          ownerExtensionId: null,
        });
    }
  }
  return rows;
}
