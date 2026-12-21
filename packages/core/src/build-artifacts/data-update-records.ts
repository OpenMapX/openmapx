/** Frozen Full Update graph data. Constructors issue no authority. */

import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "../ops/canonical-json";
import { executionRefSchema } from "../ops/execution-ref";
import { dataWorkflowReceiptSchema } from "../ops/job-evidence";
import {
  normalizeDataExecutionInput,
  ordinaryDataExecutionInputSchema,
} from "../services/data-manager/contracts/executions";
import { dataUpdateBuildSchema, dataUpdateStepSchema } from "../services/data-update-plan";
import { controlDigest } from "./control-records";
import type { ExecutionHandle } from "./execution-record";
import { readPrivateRecord, writePrivateRecord } from "./private-records";

const regionIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/);
const countryCodeSchema = z.string().regex(/^[A-Z]{2,3}$/);
const dataUpdateOperation = z.strictObject({
  kind: z.literal("data.update"),
  regionId: regionIdSchema.optional(),
  countryCodes: z.array(countryCodeSchema).max(64).optional(),
  failFast: z.boolean().optional(),
  selection: z
    .strictObject({
      revisionId: z.string().regex(/^cfg1_[A-Za-z0-9_-]{43}$/),
      steps: z.array(dataUpdateStepSchema).min(1).max(3),
      builds: z.array(dataUpdateBuildSchema).max(4),
    })
    .optional(),
});
/** Only the host CLI retains these roots to bind its Data Manager children. */
export const hostDataCommandSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("data.downloadOsm"), regionId: regionIdSchema.optional() }),
  z.strictObject({ kind: z.literal("data.downloadFonts") }),
  dataUpdateOperation,
  z.strictObject({ kind: z.literal("data.convertOverpass"), regionId: regionIdSchema.optional() }),
  z.strictObject({ kind: z.literal("data.overtureSync"), regionId: regionIdSchema }),
  z.strictObject({ kind: z.literal("data.overturePull"), regionId: regionIdSchema }),
  z.strictObject({ kind: z.literal("data.overtureIngest"), regionId: regionIdSchema }),
  z.strictObject({ kind: z.literal("data.overtureExtract"), regionId: regionIdSchema }),
  z.strictObject({
    kind: z.literal("data.overtureConflate"),
    regionId: regionIdSchema,
    restart: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("data.searchIndexBuild"), regionId: regionIdSchema }),
  z.strictObject({ kind: z.literal("data.notablePlacesBuild") }),
]);
export type HostDataCommand = z.infer<typeof hostDataCommandSchema>;
export const hostDataCommandFingerprint = (command: HostDataCommand) =>
  controlDigest(hostDataCommandSchema.parse(command));

import { controlChildOperationKey, controlChildReservationSchema } from "./lease-store";

const legacyPlan = z.strictObject({
  version: z.literal(1),
  parent: executionRefSchema,
  operation: hostDataCommandSchema,
  region: z.string().min(1).max(256),
  countries: z.array(z.string().regex(/^[A-Z]{2,3}$/)).max(256),
  domain: z.string().min(1).max(253),
  revisionId: z.string().regex(/^cfg1_[A-Za-z0-9_-]{43}$/),
  sourcesDigest: z.string().regex(/^[a-f0-9]{64}$/),
  finalRevisionId: z.string().regex(/^cfg1_[A-Za-z0-9_-]{43}$/),
  dataChildren: z.array(controlChildReservationSchema).length(3),
});
const selectedPlan = legacyPlan
  .extend({
    version: z.literal(2),
    region: z.string().max(128),
    operation: dataUpdateOperation.extend({
      selection: dataUpdateOperation.shape.selection.unwrap(),
    }),
    dataChildren: z.array(controlChildReservationSchema).min(1).max(3),
  })
  .refine(({ operation, revisionId, dataChildren, region, countries }) => {
    const { selection } = operation;
    return (
      selection.revisionId === revisionId &&
      (operation.regionId ?? "") === region &&
      controlDigest(operation.countryCodes ?? []) === controlDigest(countries) &&
      dataChildren.length === selection.steps.length &&
      dataChildren.every((slot, i) => slot.ordinal === i && slot.phase === selection.steps[i]) &&
      controlDigest(selection.steps) ===
        controlDigest(
          dataUpdateStepSchema.options.filter((step) => selection.steps.includes(step)),
        ) &&
      controlDigest(selection.builds) ===
        controlDigest(dataUpdateBuildSchema.options.filter((id) => selection.builds.includes(id)))
    );
  });
export const dataUpdatePlanSchema = z.union([legacyPlan, selectedPlan]);
export type DataUpdatePlan = z.infer<typeof dataUpdatePlanSchema>;
export function dataUpdateAddress(key: string, purpose: string) {
  const b = createHash("sha256")
    .update(`openmapx-data-update-v1\0${key}\0${purpose}`)
    .digest()
    .subarray(0, 16);
  b[6] = (b.readUInt8(6) & 15) | 64;
  b[8] = (b.readUInt8(8) & 63) | 128;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
/** Reservations and requests must name the same download, even before its result exists. */
export function refreshTransitBinding(revisionId: string, rootKey: string, includesOsm: boolean) {
  return {
    revisionId,
    ...(includesOsm ? { osmOperationKey: controlChildOperationKey(rootKey, "osm", 0) } : {}),
  };
}
export function createDataUpdatePlan(
  options: Pick<
    DataUpdatePlan,
    "parent" | "operation" | "region" | "countries" | "domain" | "revisionId" | "sourcesDigest"
  > & { serviceIds: readonly string[] },
): DataUpdatePlan {
  if (options.operation.kind !== "data.update") throw Error("Full Update operation required");
  const targets = [...options.serviceIds].sort(),
    root = options.parent;
  const selection = options.operation.selection;
  if (!selection) throw Error("Full Update must be bound to the applied selection");
  const inputs = [
    { phase: "osm" as const, input: { kind: "download-osm", region: options.region } },
    {
      phase: "transit" as const,
      input: {
        kind: "transit-sync",
        countries: options.countries,
        refresh: refreshTransitBinding(
          options.revisionId,
          root.operationKey,
          selection.steps.includes("osm"),
        ),
      },
    },
    { phase: "fonts" as const, input: { kind: "download-fonts" } },
  ];
  const dataChildren = inputs
    .filter(({ phase }) => selection.steps.includes(phase))
    .map(({ phase, input }, ordinal) =>
      controlChildReservationSchema.parse({
        version: 1,
        phase,
        ordinal,
        kind: input.kind,
        recipient: "data-manager",
        serviceIds: targets,
        operationFingerprint: controlDigest(
          normalizeDataExecutionInput(ordinaryDataExecutionInputSchema.parse(input)),
        ),
        execution: {
          executor: "data-manager",
          principal: "host-cli",
          executionId: dataUpdateAddress(root.operationKey, phase),
          operationKey: controlChildOperationKey(root.operationKey, phase, ordinal),
        },
      }),
    );
  const finalRevisionId = `cfg1_${createHash("sha256").update(`openmapx-data-update-generation-v1\0${root.operationKey}`).digest("base64url")}`;
  const { serviceIds: _targets, ...body } = options;
  const plan = dataUpdatePlanSchema.parse({
    ...body,
    version: 2,
    dataChildren,
    finalRevisionId,
  });
  if (Buffer.byteLength(JSON.stringify(plan)) > 48 * 1024)
    throw Error("Full Update plan exceeds capacity");
  return plan;
}

function validate(authority: ExecutionHandle, plan: DataUpdatePlan) {
  const s = authority;
  if (
    s.kind !== "data.update" ||
    (plan.version === 1 &&
      plan.operation.kind === "data.update" &&
      plan.operation.selection !== undefined) ||
    hostDataCommandFingerprint(plan.operation) !== s.execution.operationFingerprint
  )
    throw Error("Original Full Update authority required");
  if (
    s.execution.executor !== "host-cli" ||
    controlDigest(plan.parent) !== controlDigest(s.execution) ||
    canonicalJson(s.reservations) !== canonicalJson(plan.dataChildren) ||
    (plan.version === 2 &&
      controlDigest(plan) !==
        controlDigest(createDataUpdatePlan({ ...plan, serviceIds: s.serviceIds })))
  )
    throw Error("Full Update phase plan changed");
}
export function retainDataUpdatePlan(authority: ExecutionHandle, value: DataUpdatePlan): void {
  const plan = dataUpdatePlanSchema.parse(value);
  validate(authority, plan);
  const s = authority;
  writePrivateRecord(
    s.installation,
    "observations",
    `data-update-plan-${s.execution.operationKey}.json`,
    plan,
    true,
  );
}
export function readDataUpdatePlan(authority: ExecutionHandle): DataUpdatePlan {
  const s = authority,
    name = `data-update-plan-${s.execution.operationKey}.json`,
    raw = readPrivateRecord(s.installation, "observations", name, 128 * 1024);
  const plan = dataUpdatePlanSchema.parse(raw);
  validate(authority, plan);
  return plan;
}

/** Original indexed progress is business evidence only. A success producer must
 * additionally prove its actual children/target tree before committing. */
export function readDataWorkflowProgress(handle: ExecutionHandle) {
  if (handle.kind !== "data.update") throw Error("Original Full Update owner required");
  const name = `data-workflow-${handle.execution.operationKey}.json`,
    raw = readPrivateRecord(handle.installation, "observations", name, 65536);
  const body = z
    .strictObject({
      version: z.literal(1),
      operationKey: z.string(),
      fingerprint: z.string(),
      receipt: dataWorkflowReceiptSchema,
    })
    .parse(raw);
  if (
    body.operationKey !== handle.execution.operationKey ||
    body.fingerprint !== handle.execution.fingerprint
  )
    throw Error("Full Update checkpoint identity changed");
  return body.receipt;
}
