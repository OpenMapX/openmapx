import { createHash } from "node:crypto";
import { canonicalJson } from "@openmapx/core/ops";
import {
  type CredentialImportChoices,
  type CredentialImportPreview,
  credentialImportChoicesSchema,
} from "../../../../../packages/core/src/api/contracts/integration-admin/credential-transfer";
import { withAdministrativeConfigurationRead } from "../administrative-configuration-writer-owner";
import { integrationOwnershipSnapshot } from "../configuration-ownership-view";
import { EXTENSION_SETTING_MANAGED_CODE, managedSettingTargets } from "../extension-settings";
import type { ProspectiveConfigurationOverlay } from "../prospective-configuration";
import { decrypt, secretAad } from "../secrets";
import {
  type CredentialTransferPayload,
  decryptCredentialTransfer,
  encryptCredentialTransfer,
} from "./credential-transfer";
import { migrationSources } from "./sources";
import {
  MigrationConflict,
  type MigrationStage,
  readMigrationStage,
  replaceMigrationStage,
  retainMigrationStage,
} from "./staging";

export type CredentialPlan = {
  payload: CredentialTransferPayload;
  choices?: CredentialImportChoices;
  expectedCurrentRevisionId: string | null;
  sourceRevision: string;
  sourceSnapshot: import("@openmapx/core/ops").ConfigurationSourcesInspection;
  guard: string;
  overlay: ProspectiveConfigurationOverlay;
  entries: CredentialImportPreview["entries"];
  platformPreview?: import("@openmapx/core/api-contracts").AdminPlatformPreview;
  additionalServiceIds?: string[];
  pendingServiceIds?: string[];
};
const identity = (field: { scope: string; id: string; key: string }) =>
  `${field.scope}:${field.id}:${field.key}`;
export async function exportCredentialSelection(input: {
  actorId: string;
  selection: Array<{ scope: "integration"; id: string; key: string }>;
  passphrase: string;
}) {
  const payload = await withAdministrativeConfigurationRead({}, async (read) => {
    const entries: CredentialTransferPayload["entries"] = [],
      seen = new Set<string>();
    for (const field of input.selection) {
      if (seen.has(identity(field))) throw new MigrationConflict();
      seen.add(identity(field));
      const snapshot = await integrationOwnershipSnapshot(field.id, read),
        ownership = snapshot.ownership[field.key];
      if (!ownership?.secret || ownership.source !== "vault") throw new MigrationConflict();
      const row = read.integrationSecretRows.find(
        (r) => r.integrationId === field.id && r.key === field.key,
      );
      if (!row) throw new MigrationConflict();
      const aad = secretAad.integrationSecret(field.id, field.key);
      entries.push({ ...field, value: decrypt(row, aad) });
    }
    return { version: 1 as const, entries };
  });
  return encryptCredentialTransfer(input.actorId, payload, input.passphrase);
}
export async function prepareCredentialPlan(
  payload: CredentialTransferPayload,
  choices: CredentialImportChoices | undefined,
): Promise<CredentialPlan> {
  if (choices) choices = credentialImportChoicesSchema.parse(choices);
  const source = await migrationSources(),
    selected = new Map<string, "import" | "skip">();
  for (const choice of choices?.entries ?? []) {
    const id = identity(choice);
    if (selected.has(id) || !payload.entries.some((e) => identity(e) === id))
      throw new MigrationConflict();
    selected.set(id, choice.action);
  }
  return withAdministrativeConfigurationRead({}, async (read) => {
    const changes: ProspectiveConfigurationOverlay["changes"] = [],
      entries: CredentialImportPreview["entries"] = [],
      observations: unknown[] = [],
      bySetting = managedSettingTargets(read.extensionSettingRows ?? []);
    for (const field of payload.entries) {
      const { value: _value, ...publicField } = field,
        action = selected.get(identity(field));
      // An extension setting owns this key; a stored copy would never be read.
      if (bySetting.has(identity(field))) {
        entries.push({
          ...publicField,
          status: action === "skip" ? "skipped" : "denied",
          reason: EXTENSION_SETTING_MANAGED_CODE,
        });
        continue;
      }
      let denied = false;
      try {
        const snapshot = await integrationOwnershipSnapshot(field.id, read),
          owner = snapshot.ownership[field.key];
        observations.push({ field: publicField, ownership: snapshot.ownership });
        denied = !owner?.secret || ["env", "config.json"].includes(owner.source) || !owner.writable;
      } catch {
        denied = true;
      }
      entries.push({
        ...publicField,
        status:
          action === "skip"
            ? "skipped"
            : denied
              ? "denied"
              : action === "import"
                ? "selected"
                : "skipped",
        ...(denied ? { reason: "undeclared_or_host_owned" } : {}),
      });
      if (denied || action !== "import") continue;
      changes.push({
        kind: "integration-secret",
        integrationId: field.id,
        key: field.key,
        action: "set",
        value: field.value,
      });
    }
    if (changes.length > 512)
      for (const entry of entries)
        if (entry.status === "selected") {
          entry.status = "denied";
          entry.reason = "candidate_limit_512_changes";
        }
    const guard = createHash("sha256")
      .update(
        canonicalJson({
          sourceOwnership: source.services,
          platformOwnership: source.platform ?? null,
          services: read.serviceRows,
          integrations: read.integrationRows,
          serviceSecrets: read.serviceSecretRows,
          integrationSecrets: read.integrationSecretRows,
          observations,
        }),
      )
      .digest("hex");
    return {
      payload,
      ...(choices ? { choices } : {}),
      expectedCurrentRevisionId: source.revisionId,
      sourceRevision: source.sourceRevision,
      sourceSnapshot: source,
      guard,
      overlay: { purpose: "migration", coordinatorMode: "ensure-running", changes },
      entries,
    };
  });
}
export function credentialPlanPreview(
  stage: MigrationStage,
  plan: CredentialPlan,
): CredentialImportPreview {
  return {
    previewId: stage.previewId,
    intentFingerprint: stage.fingerprint,
    expectedCurrentRevisionId: plan.expectedCurrentRevisionId,
    expiresAt: stage.expiresAt,
    entries: plan.entries,
    applyable:
      !!plan.choices &&
      !plan.entries.some((e) => e.status === "denied") &&
      plan.overlay.changes.length > 0,
  };
}
export async function previewCredentialTransfer(input: {
  actorId: string;
  envelope: unknown;
  passphrase: string;
  choices?: CredentialImportChoices;
}) {
  const payload = await decryptCredentialTransfer(input.actorId, input.envelope, input.passphrase),
    plan = await prepareCredentialPlan(payload, input.choices),
    stage = await retainMigrationStage({
      actorId: input.actorId,
      kind: "credentials",
      value: plan,
    });
  return credentialPlanPreview(stage, plan);
}
export async function chooseCredentialTransferFields(input: {
  actorId: string;
  previewId: string;
  fingerprint: string;
  choices: CredentialImportChoices;
}) {
  const stage = await readMigrationStage({ ...input, kind: "credentials" }),
    old = stage.value as CredentialPlan,
    plan = await prepareCredentialPlan(old.payload, input.choices),
    next = await replaceMigrationStage({ ...input, kind: "credentials", value: plan });
  return credentialPlanPreview(next, plan);
}
