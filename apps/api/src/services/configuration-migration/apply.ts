import { auditEntry } from "@openmapx/core/api-contracts";
import { canonicalJson } from "@openmapx/core/ops";
import { sql } from "drizzle-orm";
import {
  type ConfigurationMigrationDocument,
  configurationMigrationDocumentSchema,
} from "../../../../../packages/core/src/api/contracts/integration-admin/configuration-migration";
import { AdminActionReauthentication } from "../../account/admin-reauthentication";
import { authPolicyKeys } from "../../account/auth-policy";
import {
  adminAuditLog,
  adminJob,
  integrationBindingRevision,
  systemSetting,
} from "../../db/schema";
import { failedIntegrationLoads, reloadIntegrations } from "../../integration-host";
import { processLogger } from "../../process-logger";
import { invalidateMapSettings } from "../../utils/map-settings";
import { JobOwnershipLost, jobOwnership, mergeJobCheckpoint } from "../admin-job-state";
import {
  withAdministrativeConfigurationJob,
  withAdministrativeConfigurationWriter,
  withConfigurationWriteTransaction,
} from "../administrative-configuration-writer-owner";
import { cacheInvalidation } from "../cache-invalidation";
import { upsertBinding } from "../capability-bindings";
import { saveIntegrationConfigRow, saveIntegrationSecretRow } from "../configuration-row-store";
import { invalidateDataUsePolicy, refreshDataUsePolicy } from "../data-use-policy";
import type { JobContext } from "../job-runner";
import { withOsmQuerySettingsWrite } from "../osm-query-engine-state";
import { type CredentialPlan, prepareCredentialPlan } from "./credential-preview";
import {
  type MigrationPlan,
  mergeTransferRows,
  prepareMigrationPlan,
  previewConfigurationMigration,
} from "./preview";
import { consumeMigrationStage, MigrationConflict, readMigrationStage } from "./staging";

type MigrationProof = { sessionId: string; nonce: Buffer; importProofToken: string };
export type MigrationResult = {
  operationId: string;
  outcome: "applied" | "partial" | "failed" | "unknown";
  steps: Array<{ scope: string; id: string; status: "applied" | "failed" | "pending" | "unknown" }>;
};
export type MigrationApplicationInput = {
  actorId: string;
  operationKey: string;
  previewId: string;
  fingerprint: string;
  kind: "migration" | "credentials";
  proof?: MigrationProof;
};
export async function runConfigurationMigrationPreview(
  ctx: JobContext,
  input: { actorId: string; operationKey: string; document: ConfigurationMigrationDocument },
) {
  const document = configurationMigrationDocumentSchema.parse(input.document),
    integrationIds = [
      ...new Set([
        ...document.integrations.map((i) => i.integrationId),
        ...document.bindings.map((b) => b.integrationId),
      ]),
    ];
  return withAdministrativeConfigurationJob(ctx, () =>
    withAdministrativeConfigurationWriter(
      { ...input, integrationIds, signal: ctx.signal },
      async (writer) => {
        return previewConfigurationMigration(document, input.actorId, writer);
      },
    ),
  );
}

/** Only application rows change. Consume the actor's exact preview, proof and
 * audit record in the same transaction, before reloading the saved providers. */
export async function runConfigurationMigration(ctx: JobContext, input: MigrationApplicationInput) {
  const stage = await readMigrationStage(input);
  const plan = stage.value as MigrationPlan | CredentialPlan;
  const integrationIds = [...new Set(plan.overlay.changes.map((c) => c.integrationId))];
  const settings = "settings" in plan ? plan.settings : {};
  const steps: MigrationResult["steps"] = plan.overlay.changes.map((c) => ({
    scope: c.kind,
    id: c.integrationId,
    status: "pending",
  }));
  for (const key of Object.keys(settings))
    steps.push({
      scope: authPolicyKeys.includes(key) ? "pending-auth" : "settings",
      id: key,
      status: "pending",
    });
  const migration: MigrationResult = { operationId: ctx.jobId, outcome: "partial", steps };
  const updates = Object.entries(settings).map(([key, value]) => ({ key, value }));
  await withOsmQuerySettingsWrite(
    Object.keys(settings),
    async () => {
      await withAdministrativeConfigurationJob(ctx, () =>
        withAdministrativeConfigurationWriter(
          {
            actorId: input.actorId,
            operationKey: input.operationKey,
            integrationIds,
            signal: ctx.signal,
          },
          (writer) =>
            withConfigurationWriteTransaction(writer, async (tx, read) => {
              if ("document" in plan) {
                await tx.execute(sql`LOCK TABLE system_setting IN SHARE ROW EXCLUSIVE MODE`);
                await tx.execute(sql`LOCK TABLE auth_policy_state IN SHARE MODE`);
              }
              const refreshed =
                "document" in plan
                  ? await prepareMigrationPlan(plan.document, writer, plan.bindingVersions)
                  : await prepareCredentialPlan(plan.payload, plan.choices);
              if (
                refreshed.guard !== plan.guard ||
                canonicalJson(refreshed.overlay) !== canonicalJson(plan.overlay) ||
                ("denials" in refreshed
                  ? refreshed.denials.length
                  : !refreshed.choices ||
                    !refreshed.overlay.changes.length ||
                    refreshed.entries.some((e) => e.status === "denied"))
              )
                throw new MigrationConflict();
              await consumeMigrationStage(stage, tx);
              if (stage.kind === "credentials") {
                if (!input.proof) throw new MigrationConflict();
                await new AdminActionReauthentication(tx).consume(
                  {
                    challengeId: input.proof.importProofToken,
                    purpose: "credential.import",
                    targetId: stage.previewId,
                    intentFingerprint: stage.fingerprint,
                    sessionId: input.proof.sessionId,
                    nonce: input.proof.nonce,
                  },
                  tx,
                );
              }
              const rows = await mergeTransferRows(read, refreshed.overlay);
              for (const change of refreshed.overlay.changes) {
                if (change.kind === "integration-config")
                  await saveIntegrationConfigRow(tx, change, rows, read);
                if (change.kind === "integration-secret")
                  await saveIntegrationSecretRow(tx, change, rows, read);
              }
              if ("document" in refreshed) {
                for (const [key, value] of Object.entries(refreshed.settings))
                  await tx
                    .insert(systemSetting)
                    .values({ key, value })
                    .onConflictDoUpdate({
                      target: systemSetting.key,
                      set: { value, updatedAt: new Date() },
                    });
                for (const binding of refreshed.document.bindings) await upsertBinding(tx, binding);
                for (const [integrationId, version] of Object.entries(refreshed.bindingVersions))
                  await tx
                    .insert(integrationBindingRevision)
                    .values({ integrationId, version })
                    .onConflictDoUpdate({
                      target: integrationBindingRevision.integrationId,
                      set: { version, updatedAt: new Date() },
                    });
              }
              await tx.insert(adminAuditLog).values({
                actorUserId: writer.actorId,
                ...auditEntry(
                  stage.kind === "credentials"
                    ? "credential.import"
                    : "configuration.migration.apply",
                ),
                targetId: stage.previewId,
                details: {
                  jobId: ctx.jobId,
                  selected: refreshed.overlay.changes.map((c) => ({
                    kind: c.kind,
                    id: c.integrationId,
                    keys: "set" in c ? Object.keys(c.set) : "key" in c ? [c.key] : [c.capability],
                  })),
                },
              });
              for (const step of steps) if (step.scope === "settings") step.status = "applied";
              // If interrupted after commit, report pending activation and never replay writes.
              const [owned] = await tx
                .update(adminJob)
                .set(mergeJobCheckpoint({ migration }))
                .where(jobOwnership(ctx.jobId, ctx.execution))
                .returning({ id: adminJob.id });
              if (!owned) throw new JobOwnershipLost();
            }),
        ),
      );
      if (updates.length) {
        invalidateMapSettings();
        invalidateDataUsePolicy(updates);
      }
    },
    (error) =>
      processLogger.warn(
        { err: error },
        "OSM query settings could not be reloaded after the configuration migration",
      ),
  );
  if (updates.length) await refreshDataUsePolicy();
  if (updates.length || integrationIds.length) await cacheInvalidation.settingsChanged();
  if (integrationIds.length) {
    try {
      await reloadIntegrations();
      const failed = new Set(failedIntegrationLoads(integrationIds).map(({ id }) => id));
      for (const step of steps)
        if (step.scope.startsWith("integration-") && !failed.has(step.id)) step.status = "applied";
    } catch {
      processLogger.warn("Imported settings saved but integration reload failed");
    }
  }
  if (steps.every((s) => s.status === "applied")) migration.outcome = "applied";
  return { value: migration, result: { ...ctx.checkpointResult, migration } };
}
