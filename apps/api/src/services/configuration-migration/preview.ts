import { createHash, randomBytes, randomUUID } from "node:crypto";
import { authPolicySettingsSchema } from "@openmapx/core/api-contracts";
import { uuidv7 } from "@openmapx/core/ids/uuidv7";
import { canonicalJson } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { isPlatformOrderedCapability } from "@openmapx/core/utils/platform-endpoints";
import { sql } from "drizzle-orm";
import {
  type ConfigurationMigrationDocument,
  type ConfigurationMigrationPreview,
  configurationMigrationDocumentSchema,
} from "../../../../../packages/core/src/api/contracts/integration-admin/configuration-migration";
import {
  authPolicyDraft,
  authPolicyKeys,
  defaultAuthPolicySettings,
  loadAuthPolicy,
} from "../../account/auth-policy";
import { systemSetting } from "../../db/schema";
import {
  type AdministrativeConfigurationReadContext,
  closeAdministrativeConfigurationRead,
  openAdministrativeConfigurationRead,
  withAdministrativeConfigurationReadScope,
} from "../administrative-configuration-context";
import {
  type AdministrativeConfigurationWriter,
  administrativeConfigurationState,
  withAdministrativeConfigurationRead,
} from "../administrative-configuration-writer-owner";
import { type Overlay, parseOverlay } from "../configuration-overlay";
import { integrationOwnershipSnapshot } from "../configuration-ownership-view";
import { mergeOverlay } from "../configuration-preview";
import { resolveIntegrationSnapshot } from "../configuration-source-fingerprint";
import { EXTENSION_SETTING_MANAGED_CODE, managedSettingTargets } from "../extension-settings";
import { bindingContentRevision, capturedBindingState } from "../integration-binding-state";
import { isSetInEnvironment, matchesDeclaredType, SETTING_DEFS } from "../settings";
import { MigrationConflict, retainMigrationStage } from "./staging";

export type TransferOverlay = {
  purpose: "migration";
  coordinatorMode: "ensure-running";
  changes: Extract<Overlay["changes"][number], { integrationId: string }>[];
};
export type MigrationPlan = {
  document: ConfigurationMigrationDocument;
  guard: string;
  overlay: TransferOverlay;
  settings: Record<string, unknown>;
  bindingVersions: Record<string, string>;
  denials: string[];
};
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
export async function prepareMigrationPlan(
  raw: unknown,
  writer: AdministrativeConfigurationWriter,
  retainedBindingVersions?: Record<string, string>,
): Promise<MigrationPlan> {
  const document = configurationMigrationDocumentSchema.parse(raw),
    owner = administrativeConfigurationState(writer);
  return withAdministrativeConfigurationRead({}, async (read) => {
    const changes: TransferOverlay["changes"] = [],
      denials: string[] = [],
      settings: Record<string, unknown> = {},
      bindingVersions: Record<string, string> = { ...retainedBindingVersions },
      observations: unknown[] = [],
      bySetting = managedSettingTargets(read.extensionSettingRows ?? []);
    // A key an extension setting owns is refused with the setting's code: a
    // value migrated into it would never be read.
    const refusal = (id: string, key: string) =>
      bySetting.has(`integration:${id}:${key}`) ? EXTENSION_SETTING_MANAGED_CODE : "not_portable";
    const seen = new Set<string>();
    const unique = (identity: string) => {
      if (seen.has(identity)) throw new MigrationConflict();
      seen.add(identity);
    };
    for (const installation of document.installations) {
      const target = read.integrations.find((i) => i.id === installation.integrationId);
      if (!target) {
        denials.push(`integration:${installation.integrationId}:installation_required`);
        document.prerequisites.push({
          scope: "integration",
          id: installation.integrationId,
          source: "missing",
          reason: "installation_required",
        });
      } else if (installation.version && target.manifest.version !== installation.version)
        denials.push(`integration:${installation.integrationId}:installation_version_changed`);
    }
    for (const entry of document.integrations) {
      unique(`integration:${entry.integrationId}`);
      if (!read.integrations.some((i) => i.id === entry.integrationId)) {
        denials.push(`integration:${entry.integrationId}:installation_required`);
        continue;
      }
      const snapshot = await integrationOwnershipSnapshot(entry.integrationId, read);
      observations.push({
        id: entry.integrationId,
        revision: snapshot.revision,
        ownership: snapshot.ownership,
      });
      for (const key of Object.keys(entry.config))
        if (
          !snapshot.ownership[key]?.writable ||
          snapshot.ownership[key]?.secret ||
          bySetting.has(`integration:${entry.integrationId}:${key}`)
        )
          denials.push(
            `integration:${entry.integrationId}:${key}:${refusal(entry.integrationId, key)}`,
          );
      changes.push({
        kind: "integration-config",
        integrationId: entry.integrationId,
        set: entry.config,
        unset: [],
      });
    }
    for (const prerequisite of document.prerequisites) {
      if (prerequisite.reason !== "credential_required" || !prerequisite.key) continue;
      if (
        prerequisite.scope !== "integration" ||
        !document.integrations.some((e) => e.integrationId === prerequisite.id) ||
        !read.integrations.some((i) => i.id === prerequisite.id)
      )
        continue;
      const snapshot = await integrationOwnershipSnapshot(prerequisite.id, read),
        field = snapshot.resolved[prerequisite.key],
        ownership = snapshot.ownership[prerequisite.key];
      if (
        !ownership?.secret ||
        (!["env", "config.json"].includes(ownership.source) &&
          (!field || field.value === null || field.value === undefined || field.value === ""))
      )
        denials.push(
          `${prerequisite.scope}:${prerequisite.id}:${prerequisite.key}:credential_required`,
        );
    }
    const existingSettings = await owner.connection
        .select({
          key: systemSetting.key,
          value: systemSetting.value,
          rowVersion: sql<string>`xmin::text`,
        })
        .from(systemSetting)
        .orderBy(systemSetting.key),
      policy = await loadAuthPolicy(owner.connection);
    for (const [key, value] of Object.entries(document.settings)) {
      const def = SETTING_DEFS.find((d) => d.key === key);
      if (
        !def ||
        def.secret ||
        def.envOnly ||
        key === "dataUse.approvedSources" ||
        key === "dataUse.remoteBindings" ||
        (key === "dataUse.localQueriesOnly" && value === false) ||
        isSetInEnvironment(def, read.env) ||
        !matchesDeclaredType(def, value)
      )
        denials.push(`account:settings:${key}:not_portable`);
      else settings[key] = value;
    }
    authPolicySettingsSchema.parse({
      ...defaultAuthPolicySettings,
      ...authPolicyDraft(Object.fromEntries(existingSettings.map((r) => [r.key, r.value]))),
      ...authPolicyDraft(settings),
    });
    for (const binding of document.bindings) {
      unique(`binding:${binding.integrationId}:${binding.capability}`);
      if (isPlatformOrderedCapability(binding.capability)) {
        denials.push(
          `integration:${binding.integrationId}:${binding.capability}:BINDING_PLATFORM_ORDERED`,
        );
        continue;
      }
      const integration = read.integrations.find((i) => i.id === binding.integrationId),
        service = read.services.find((s) => s.manifest.id === binding.serviceId);
      if (
        !integration?.manifest.requires?.some((r) => r.capability === binding.capability) ||
        !service?.enabled ||
        !services.getProvidedCapabilityNames(service.manifest.provides).includes(binding.capability)
      ) {
        denials.push(`integration:${binding.integrationId}:${binding.capability}:missing_provider`);
        continue;
      }
      const version = bindingVersions[binding.integrationId] ?? randomUUID();
      bindingVersions[binding.integrationId] = version;
      const before = capturedBindingState(read, binding.integrationId),
        next = {
          ...before.bindings,
          ...Object.fromEntries(
            document.bindings
              .filter((b) => b.integrationId === binding.integrationId)
              .map((b) => [b.capability, b.serviceId]),
          ),
        };
      changes.push({
        kind: "integration-binding",
        ...binding,
        expectedServiceId: before.bindings[binding.capability] ?? null,
        expectedRevision: before.revision,
        nextVersion: version,
        desiredRevision: bindingContentRevision(binding.integrationId, next),
      });
    }
    if (changes.length > 512) denials.push("migration:maximum_512_changes");
    const guard = digest({
      services: read.services.map((s) => ({ manifest: s.manifest, enabled: s.enabled })),
      integrations: read.integrations.map((i) => ({
        id: i.id,
        manifest: i.manifest,
        directory: i.directory,
      })),
      integrationRows: read.integrationRows,
      integrationSecretRows: read.integrationSecretRows,
      bindings: read.bindingRows,
      bindingRevisions: read.bindingRevisionRows,
      settings: existingSettings,
      observations,
      authPolicyRevision: policy.revision,
    });
    return {
      document,
      guard,
      overlay: { purpose: "migration", coordinatorMode: "ensure-running", changes },
      settings,
      bindingVersions,
      denials,
    };
  });
}
/** Validate the resulting values, including overrides and secrets, before staging or saving. */
export async function mergeTransferRows(
  context: AdministrativeConfigurationReadContext,
  overlay: TransferOverlay,
) {
  const rows = await mergeOverlay(context, parseOverlay(overlay));
  if (!overlay.changes.length) return rows;
  const proposed = openAdministrativeConfigurationRead(rows);
  try {
    await withAdministrativeConfigurationReadScope(proposed, () =>
      resolveIntegrationSnapshot(proposed),
    );
    return rows;
  } finally {
    closeAdministrativeConfigurationRead(proposed);
  }
}

export async function previewConfigurationMigration(
  raw: unknown,
  actorId: string,
  writer: AdministrativeConfigurationWriter,
) {
  const plan = await prepareMigrationPlan(raw, writer);
  if (!plan.denials.length)
    await withAdministrativeConfigurationRead({}, (read) => mergeTransferRows(read, plan.overlay));
  const stage = plan.denials.length
    ? {
        previewId: uuidv7(),
        fingerprint: randomBytes(32).toString("hex"),
        expiresAt: new Date(Date.now() + 600000).toISOString(),
      }
    : await retainMigrationStage({ actorId, kind: "migration", value: plan });
  return migrationPlanPreview(stage, plan);
}
export function migrationPlanPreview(
  stage: { previewId: string; fingerprint: string; expiresAt: string },
  plan: MigrationPlan,
): ConfigurationMigrationPreview {
  return {
    previewId: stage.previewId,
    fingerprint: stage.fingerprint,
    expiresAt: stage.expiresAt,
    denials: plan.denials,
    prerequisites: plan.document.prerequisites,
    changes: [
      ...plan.overlay.changes.map((change) => ({
        scope: change.kind,
        id: change.integrationId,
        keys:
          "set" in change
            ? Object.keys(change.set)
            : "capability" in change
              ? [change.capability]
              : [],
      })),
      ...Object.keys(plan.settings).map((key) => ({
        scope: authPolicyKeys.includes(key) ? "pending-auth" : "settings",
        id: key,
        keys: [key],
      })),
    ],
  };
}
