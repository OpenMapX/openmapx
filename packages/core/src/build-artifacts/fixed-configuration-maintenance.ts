/** Pure closed maintenance graph construction. Plans are data; only the actual
 * production admission/store may turn one into original owner authority. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { COMPONENT_ID_PATTERN } from "../component-id";
import {
  type ConfigurationHandoffIntent,
  configurationHandoffIntentSchema,
} from "../ops/configuration-handoff-records";
import {
  type ConfigurationMaintenancePrepare,
  type ConfigurationMaintenanceStep,
  configurationMaintenanceEffectFingerprint,
  configurationMaintenancePrepareSchema,
  configurationMaintenanceStepSchema,
  protectedConfigurationServiceIdSchema,
} from "../ops/configuration-maintenance";
import { type OpsOperation, opsOperationSchema } from "../ops/contract";
import {
  type ExecutionRef,
  executionFingerprint,
  executionRefSchema,
  type RetainedParentExecution,
  retainedParentExecutionSchema,
} from "../ops/execution-identity";
import { canonicalJson, opsOperationFingerprint } from "../ops/fingerprint";
import { servicePullResultSchema } from "../ops/service-operation-records";
import { dataConfigurationFencePrepareSchema } from "../services/data-manager/contracts/configuration-maintenance";
import { generationHardlinksPlanSchema } from "../services/data-manager/contracts/executions";
import { strictlyAscending } from "../utils/strictlyAscending";
import {
  type ConfigurationReleaseSnapshot,
  configurationReleaseSnapshotSchema,
} from "./configuration-release-snapshot";
import { controlDigest } from "./control-records";
import {
  type ControlChildReservation,
  controlChildOperationKey,
  controlChildReservationSchema,
} from "./lease-store";

const ids = z
  .array(z.string().regex(COMPONENT_ID_PATTERN))
  .min(1)
  .max(256)
  .refine(strictlyAscending);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const coordinatorImageSchema = z.strictObject({
  action: z.enum(["apply", "update"]),
  noDeps: z.boolean(),
  imageReference: servicePullResultSchema.shape.imageReference,
  imageId: servicePullResultSchema.shape.imageId,
  releaseSelectionDigest: servicePullResultSchema.shape.releaseSelectionDigest,
});
export const fixedConfigurationMaintenancePlanSchema = z.strictObject({
  version: z.literal(1),
  prepare: executionRefSchema,
  operation: configurationMaintenancePrepareSchema,
  apiParent: retainedParentExecutionSchema.refine((value) => value.issuer === "api"),
  candidateRecordDigest: digest,
  sourceAuthorityRevision: z.string().min(1).max(128),
  previewDigest: digest,
  coordinatorImage: coordinatorImageSchema.optional(),
  handoff: configurationHandoffIntentSchema.optional(),
  release: configurationReleaseSnapshotSchema.optional(),
  nestedHandoff: z.lazy(() => controlChildReservationSchema).optional(),
  serviceIds: ids,
  planDigest: digest,
  hardlinkPlan: generationHardlinksPlanSchema,
  steps: z.array(configurationMaintenanceStepSchema).min(1).max(32),
  reservations: z
    .array(z.lazy(() => controlChildReservationSchema))
    .min(2)
    .max(33),
  dmPrepare: dataConfigurationFencePrepareSchema,
});
export type FixedConfigurationMaintenancePlan = z.infer<
  typeof fixedConfigurationMaintenancePlanSchema
>;
type GenerationOperation = Extract<
  OpsOperation,
  {
    kind:
      | "stack.render"
      | "serviceSelection.apply"
      | "serviceConfig.apply"
      | "integrationConfig.apply"
      | "vault.apply";
  }
>;
/** The fixed execution address of the child `phase`/`ordinal` under the operation key `root`. */
export function fixedChildAddress(
  root: string,
  phase: string,
  ordinal: number,
  executor: "ops-agent" | "data-manager" | "host-cli",
) {
  const bytes = createHash("sha256")
    .update(`openmapx-fixed-configuration-maintenance-v1\0${root}\0${phase}\0${ordinal}`)
    .digest();
  const executionId =
    executor === "ops-agent"
      ? `job1_${bytes.toString("base64url").slice(0, 32)}`
      : (() => {
          const value = Buffer.from(bytes.subarray(0, 16));
          value[6] = (value.readUInt8(6) & 15) | 64;
          value[8] = (value.readUInt8(8) & 63) | 128;
          const h = value.toString("hex");
          return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
        })();
  return {
    executor,
    principal: executor === "host-cli" ? ("host-cli" as const) : ("api" as const),
    executionId,
    operationKey: controlChildOperationKey(
      root,
      phase as ControlChildReservation["phase"],
      ordinal,
    ),
  };
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
type FixedConfigurationMaintenanceInput = {
  prepare: ExecutionRef;
  operation: ConfigurationMaintenancePrepare;
  apiParent: RetainedParentExecution;
  /** The candidate's generation operation; a release plan may omit it, since
   * its helper renders the generation it commits. */
  apply?: GenerationOperation;
  candidateRecordDigest: string;
  sourceAuthorityRevision: string;
  previewDigest: string;
  hardlinkPlan: z.infer<typeof generationHardlinksPlanSchema>;
  serviceIds: readonly string[];
  recreateServiceIds: readonly string[];
  coordinatorImage?: z.infer<typeof coordinatorImageSchema>;
  handoff?: ConfigurationHandoffIntent;
  release?: ConfigurationReleaseSnapshot;
};
/** Whether the prepare, its parent and, when given, the generation operation disagree. */
function bindingConflict(
  prepare: ExecutionRef,
  operation: ConfigurationMaintenancePrepare,
  parent: RetainedParentExecution,
  apply: GenerationOperation | undefined,
): boolean {
  return (
    parent.issuer !== "api" ||
    prepare.executor !== "ops-agent" ||
    prepare.principal !== "api" ||
    prepare.operationFingerprint !== opsOperationFingerprint(operation) ||
    (apply !== undefined &&
      (![
        "stack.render",
        "serviceSelection.apply",
        "serviceConfig.apply",
        "integrationConfig.apply",
        "vault.apply",
      ].includes(apply.kind) ||
        !("revisionId" in apply) ||
        !("expectedCurrentRevisionId" in apply) ||
        !("expectedSourceRevision" in apply) ||
        !("coordinatorMode" in apply) ||
        apply.maintenanceId !== operation.maintenanceId ||
        apply.candidateId !== operation.candidateId ||
        apply.revisionId !== operation.revisionId ||
        apply.expectedCurrentRevisionId !== operation.expectedCurrentRevisionId ||
        apply.expectedSourceRevision !== operation.expectedSourceRevision ||
        apply.coordinatorMode !== operation.coordinatorMode ||
        opsOperationFingerprint(apply) !== operation.applyOperationFingerprint)) ||
    operation.applyOperationKey !==
      controlChildOperationKey(prepare.operationKey, "configuration-commit", 0) ||
    prepare.deadlineAt > parent.deadlineAt ||
    prepare.fingerprint !==
      executionFingerprint({
        kind: operation.kind,
        operationFingerprint: prepare.operationFingerprint,
        deadlineAt: prepare.deadlineAt,
        parent,
      })
  );
}
/**
 * The plan of a release maintenance: one `release-handoff` step, in which the
 * agent launches the candidate's release helper, and a data fence without a
 * hardlink plan. The agent renders nothing; the helper renders and commits.
 */
function buildFixedReleaseMaintenancePlan(
  input: FixedConfigurationMaintenanceInput & { release: ConfigurationReleaseSnapshot },
): FixedConfigurationMaintenancePlan {
  const prepare = executionRefSchema.parse(input.prepare),
    operation = configurationMaintenancePrepareSchema.parse(input.operation),
    apply = input.apply
      ? (opsOperationSchema.parse(input.apply) as GenerationOperation)
      : undefined,
    serviceIds = ids.parse(input.serviceIds),
    hardlinkPlan = generationHardlinksPlanSchema.parse(input.hardlinkPlan),
    parent = retainedParentExecutionSchema.parse(input.apiParent),
    release = configurationReleaseSnapshotSchema.parse(input.release);
  if (bindingConflict(prepare, operation, parent, apply))
    throw Error("Fixed maintenance candidate binding conflict");
  if (
    operation.followUp !== "platform-apply" ||
    input.coordinatorImage ||
    input.recreateServiceIds.length !== 0 ||
    hardlinkPlan.plan.length !== 0
  )
    throw Error("Fixed checked release plan conflict");
  const intent = {
    kind: "release-helper" as const,
    maintenanceId: operation.maintenanceId,
    candidateId: operation.candidateId,
    releaseId: release.releaseId,
    manifestDigest: release.manifestDigest,
  };
  const { kind: _kind, ...binding } = operation;
  const planDigest = createHash("sha256")
    .update("openmapx-configuration-maintenance-plan-v1\0")
    .update(
      canonicalJson({
        version: 1,
        binding,
        serviceIds,
        release,
        steps: [
          {
            phase: "release-handoff",
            operation: intent,
            prerequisites: [],
            ordinal: 0,
            serviceIds,
          },
        ],
      }),
    )
    .digest("hex");
  const body = { ...intent, planDigest };
  const execution = fixedChildAddress(prepare.operationKey, "release-handoff", 0, "ops-agent"),
    operationFingerprint = configurationMaintenanceEffectFingerprint(body);
  const step = configurationMaintenanceStepSchema.parse({
    phase: "release-handoff",
    ordinal: 0,
    operation: body,
    operationKey: execution.operationKey,
    operationFingerprint,
    serviceIds,
    prerequisites: [],
  });
  const dmPrepare = dataConfigurationFencePrepareSchema.parse({
    maintenanceId: operation.maintenanceId,
    candidateId: operation.candidateId,
    ownerPrepare: prepare,
    planDigest,
    serviceIds,
    revisionId: operation.revisionId,
    hardlinkPlanDigest: null,
    coordinatorMode: operation.coordinatorMode,
  });
  const reservations: ControlChildReservation[] = [
    {
      version: 1,
      phase: "configuration-fence",
      ordinal: 1,
      kind: "configuration-maintenance.prepare",
      recipient: "data-manager",
      serviceIds,
      execution: fixedChildAddress(prepare.operationKey, "configuration-fence", 1, "data-manager"),
      operationFingerprint: controlDigest({
        kind: "configuration-maintenance.prepare",
        ...dmPrepare,
      }),
    },
    {
      version: 1,
      phase: "release-handoff",
      ordinal: 0,
      kind: "release-helper",
      recipient: "ops-agent",
      serviceIds,
      execution,
      operationFingerprint,
    },
  ];
  return freeze(
    fixedConfigurationMaintenancePlanSchema.parse({
      version: 1,
      prepare,
      operation,
      apiParent: parent,
      candidateRecordDigest: input.candidateRecordDigest,
      sourceAuthorityRevision: input.sourceAuthorityRevision,
      previewDigest: input.previewDigest,
      release,
      serviceIds,
      planDigest,
      hardlinkPlan,
      steps: [step],
      reservations,
      dmPrepare,
    }),
  );
}
export function buildFixedConfigurationMaintenancePlan(
  input: FixedConfigurationMaintenanceInput,
): FixedConfigurationMaintenancePlan {
  if (input.release && !input.handoff)
    return buildFixedReleaseMaintenancePlan({ ...input, release: input.release });
  if (!input.apply) throw Error("Fixed maintenance candidate binding conflict");
  const prepare = executionRefSchema.parse(input.prepare),
    operation = configurationMaintenancePrepareSchema.parse(input.operation),
    apply = opsOperationSchema.parse(input.apply) as GenerationOperation,
    serviceIds = ids.parse(input.serviceIds),
    hardlinkPlan = generationHardlinksPlanSchema.parse(input.hardlinkPlan),
    parent = retainedParentExecutionSchema.parse(input.apiParent);
  if (bindingConflict(prepare, operation, parent, apply))
    throw Error("Fixed maintenance candidate binding conflict");
  const recreates = [...new Set(input.recreateServiceIds)].sort();
  const handoff = input.handoff ? configurationHandoffIntentSchema.parse(input.handoff) : undefined;
  const release = input.release
    ? configurationReleaseSnapshotSchema.parse(input.release)
    : undefined;
  if (
    (handoff?.mode.kind === "release") !== (release !== undefined) ||
    (release &&
      (!handoff ||
        handoff.mode.kind !== "release" ||
        input.coordinatorImage ||
        recreates.length !== 0 ||
        handoff.mode.releaseId !== release.releaseId ||
        handoff.mode.manifestDigest !== release.manifestDigest ||
        handoff.serviceIds.some((id) => !Object.hasOwn(release.serviceImages, id))))
  )
    throw Error("Fixed checked release handoff conflict");
  if (
    handoff &&
    (operation.followUp !== "platform-apply" ||
      handoff.serviceIds.some((id) => !serviceIds.includes(id) || recreates.includes(id)))
  )
    throw Error("Fixed protected handoff scope conflict");
  if (
    input.coordinatorImage &&
    (canonicalJson(recreates) !== '["data-manager"]' ||
      (input.coordinatorImage.action === "apply" && input.coordinatorImage.noDeps))
  )
    throw Error("Fixed coordinator image expectation conflict");
  if (
    recreates.length !== input.recreateServiceIds.length ||
    recreates.some(
      (id) =>
        !serviceIds.includes(id) || protectedConfigurationServiceIdSchema.safeParse(id).success,
    ) ||
    (operation.followUp === "render-only" && recreates.length) ||
    (operation.followUp === "service-apply" && !recreates.length)
  )
    throw Error("Fixed maintenance continuation conflict");
  const intents: {
    phase: ConfigurationMaintenanceStep["phase"];
    operation: Record<string, unknown> & { kind: string };
    prerequisites: number[];
  }[] = [{ phase: "configuration-commit", operation: apply, prerequisites: [] }];
  if (hardlinkPlan.plan.length)
    intents.push({
      phase: "maintenance-hardlinks",
      operation: {
        kind: "configuration.hardlinks.apply",
        maintenanceId: operation.maintenanceId,
        candidateId: operation.candidateId,
        revisionId: operation.revisionId,
        coordinatorMode: operation.coordinatorMode,
      },
      prerequisites: [0],
    });
  for (const serviceId of recreates)
    intents.push({
      phase: "maintenance-recreate",
      operation: {
        kind: input.coordinatorImage?.noDeps ? "service.recreateIsolated" : "service.recreate",
        serviceId,
        expectedConfigurationRevisionId: operation.revisionId,
        maintenanceId: operation.maintenanceId,
      },
      prerequisites: [intents.length - 1],
    });
  if (handoff)
    intents.push({
      phase: "maintenance-handoff",
      operation: {
        ...handoff,
        kind: "configurationHandoff.prepare",
        maintenanceId: operation.maintenanceId,
        candidateId: operation.candidateId,
        expectedCurrentRevisionId: operation.revisionId,
      },
      prerequisites: [intents.length - 1],
    });
  if (intents.length > 32) throw Error("Fixed maintenance effect capacity exceeded");
  const { kind: _kind, ...binding } = operation;
  const planDigest = createHash("sha256")
    .update("openmapx-configuration-maintenance-plan-v1\0")
    .update(
      canonicalJson({
        version: 1,
        binding,
        serviceIds,
        ...(input.coordinatorImage ? { coordinatorImage: input.coordinatorImage } : {}),
        ...(handoff ? { handoff } : {}),
        ...(release ? { release } : {}),
        steps: intents.map((step, ordinal) => ({ ...step, ordinal, serviceIds })),
      }),
    )
    .digest("hex");
  const reservations: ControlChildReservation[] = [];
  const steps = intents.map((intent, ordinal) => {
    const body =
      intent.phase === "configuration-commit"
        ? intent.operation
        : { ...intent.operation, planDigest };
    const execution = fixedChildAddress(prepare.operationKey, intent.phase, ordinal, "ops-agent"),
      operationFingerprint = configurationMaintenanceEffectFingerprint(body);
    reservations.push({
      version: 1,
      phase: intent.phase,
      ordinal,
      kind: body.kind,
      recipient: "ops-agent",
      serviceIds,
      execution,
      operationFingerprint,
    });
    return configurationMaintenanceStepSchema.parse({
      phase: intent.phase,
      ordinal,
      operation: body,
      operationKey: execution.operationKey,
      operationFingerprint,
      serviceIds,
      prerequisites: intent.prerequisites,
    });
  });
  const dmPrepare = dataConfigurationFencePrepareSchema.parse({
    maintenanceId: operation.maintenanceId,
    candidateId: operation.candidateId,
    ownerPrepare: prepare,
    planDigest,
    serviceIds,
    revisionId: operation.revisionId,
    hardlinkPlanDigest: hardlinkPlan.plan.length ? controlDigest(hardlinkPlan) : null,
    coordinatorMode: operation.coordinatorMode,
  });
  reservations.push({
    version: 1,
    phase: "configuration-fence",
    ordinal: steps.length,
    kind: "configuration-maintenance.prepare",
    recipient: "data-manager",
    serviceIds,
    execution: fixedChildAddress(
      prepare.operationKey,
      "configuration-fence",
      steps.length,
      "data-manager",
    ),
    operationFingerprint: controlDigest({
      kind: "configuration-maintenance.prepare",
      ...dmPrepare,
    }),
  });
  const handoffStep = steps.find((step) => step.phase === "maintenance-handoff");
  const nestedHandoff =
    handoff && handoffStep
      ? {
          version: 1 as const,
          phase: "configuration-handoff" as const,
          ordinal: 0,
          kind: "configuration-helper",
          recipient: "configuration-helper" as const,
          serviceIds: handoff.serviceIds,
          execution: fixedChildAddress(
            handoffStep.operationKey,
            "configuration-handoff",
            0,
            "host-cli",
          ),
          operationFingerprint: controlDigest({
            kind: "configuration-helper",
            handoffId: handoff.handoffId,
            intentDigest: controlDigest(handoffStep.operation),
          }),
        }
      : undefined;
  return freeze(
    fixedConfigurationMaintenancePlanSchema.parse({
      version: 1,
      prepare,
      operation,
      apiParent: parent,
      candidateRecordDigest: input.candidateRecordDigest,
      sourceAuthorityRevision: input.sourceAuthorityRevision,
      previewDigest: input.previewDigest,
      ...(input.coordinatorImage ? { coordinatorImage: input.coordinatorImage } : {}),
      ...(handoff ? { handoff, nestedHandoff } : {}),
      ...(release ? { release } : {}),
      serviceIds,
      planDigest,
      hardlinkPlan,
      steps,
      reservations,
      dmPrepare,
    }),
  );
}
/** Restore comparisons recompute every derived body/address from the original
 * retained inputs. A schema-valid summary is not a frozen graph. */
export function assertFixedConfigurationMaintenancePlan(
  value: FixedConfigurationMaintenancePlan,
): void {
  const plan = fixedConfigurationMaintenancePlanSchema.parse(value),
    first = plan.steps[0];
  if (first?.phase === "release-handoff" && plan.release && !plan.handoff) {
    const rebuilt = buildFixedConfigurationMaintenancePlan({
      prepare: plan.prepare,
      operation: plan.operation,
      apiParent: plan.apiParent,
      candidateRecordDigest: plan.candidateRecordDigest,
      sourceAuthorityRevision: plan.sourceAuthorityRevision,
      previewDigest: plan.previewDigest,
      release: plan.release,
      hardlinkPlan: plan.hardlinkPlan,
      serviceIds: plan.serviceIds,
      recreateServiceIds: [],
    });
    if (canonicalJson(rebuilt) !== canonicalJson(plan))
      throw Error("Fixed maintenance graph changed");
    return;
  }
  if (!first || first.phase !== "configuration-commit")
    throw Error("Missing fixed generation step");
  const recreateServiceIds = plan.steps.flatMap((step) =>
    step.operation.kind === "service.recreate" || step.operation.kind === "service.recreateIsolated"
      ? [step.operation.serviceId]
      : [],
  );
  const rebuilt = buildFixedConfigurationMaintenancePlan({
    prepare: plan.prepare,
    operation: plan.operation,
    apiParent: plan.apiParent,
    apply: first.operation as GenerationOperation,
    candidateRecordDigest: plan.candidateRecordDigest,
    sourceAuthorityRevision: plan.sourceAuthorityRevision,
    previewDigest: plan.previewDigest,
    ...(plan.coordinatorImage ? { coordinatorImage: plan.coordinatorImage } : {}),
    ...(plan.handoff ? { handoff: plan.handoff } : {}),
    ...(plan.release ? { release: plan.release } : {}),
    hardlinkPlan: plan.hardlinkPlan,
    serviceIds: plan.serviceIds,
    recreateServiceIds,
  });
  if (canonicalJson(rebuilt) !== canonicalJson(plan))
    throw Error("Fixed maintenance graph changed");
}
