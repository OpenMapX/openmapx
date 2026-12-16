import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "./canonical-json";
import { OPS_KIND_POLICIES, type OpsOperationKind } from "./contract";
import { executionRefSchema } from "./execution-ref";

export { type ControlIssuer, type ExecutionRef, executionRefSchema } from "./execution-ref";

const apiParentIdentitySchema = z.strictObject({
  issuer: z.literal("api"),
  apiJobId: z.uuid(),
  apiOwnerVersion: z.number().int().positive().safe(),
  operationKey: z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  deadlineAt: z.number().int().nonnegative().safe(),
  attemptId: z.uuid(),
  assertionDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
const roleParentIdentitySchema = z
  .strictObject({
    issuer: z.enum(["ops-agent", "data-manager", "host-cli"]),
    execution: executionRefSchema,
    operationKey: z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    deadlineAt: z.number().int().nonnegative().safe(),
  })
  .refine(
    (p) =>
      p.issuer === p.execution.executor &&
      p.operationKey === p.execution.operationKey &&
      p.fingerprint === p.execution.fingerprint &&
      p.deadlineAt === p.execution.deadlineAt,
  );
const parentIdentitySchema = z.union([apiParentIdentitySchema, roleParentIdentitySchema]);
/** Persisted identity is evidence only; parsing it does not authenticate a parent. */
export type RetainedParentExecution = z.infer<typeof parentIdentitySchema>;
declare const verifiedParent: unique symbol;
export type VerifiedParentExecution = Readonly<RetainedParentExecution> & {
  readonly [verifiedParent]: true;
};

import { verifiedParents } from "./verified-parent-internal";
export type ExecutionAdmission = { requestedDeadlineAt?: number; parent?: VerifiedParentExecution };
export const retainedParentExecutionSchema = parentIdentitySchema;
export const OPS_MAX_EXECUTION_MS = 7 * 24 * 3600_000;
export const OPS_SETTLEMENT_MS = 30_000 as const;
const futureBudgets: Readonly<Record<string, number>> = {
  "artifactTransfer.import": 72 * 3600_000,
  "artifactTransfer.export": 72 * 3600_000,
  // The host's `openmapx backup create`, and its service leases.
  "backup.create": 12 * 3600_000,
  "catalog.validate": 72 * 3600_000,
  "catalog.activate": 3600_000,
  "data.downloadOsm": 24 * 3600_000,
  "data.downloadFonts": 24 * 3600_000,
  "data.update": 24 * 3600_000,
  "data.convertOverpass": 24 * 3600_000,
  "data.overtureSync": 24 * 3600_000,
  "data.overturePull": 24 * 3600_000,
  "data.overtureIngest": 24 * 3600_000,
  "data.overtureExtract": 24 * 3600_000,
  "data.overtureConflate": 24 * 3600_000,
  "data.searchIndexBuild": 24 * 3600_000,
  "data.notablePlacesBuild": 24 * 3600_000,
  "platform.config.apply": 3600_000,
  "configuration-helper": 3600_000,
  "download-osm": 24 * 3600_000,
  "download-fonts": 24 * 3600_000,
  "convert-overpass": 24 * 3600_000,
  "transit-sync": 24 * 3600_000,
  "overture-pull": 24 * 3600_000,
  "overture-ingest": 24 * 3600_000,
  "overture-extract": 24 * 3600_000,
  "overture-conflate": 24 * 3600_000,
  "overture-sync": 24 * 3600_000,
  "search-index-build": 24 * 3600_000,
  "notable-places-build": 24 * 3600_000,
  "configuration-maintenance.prepare": 60_000,
  "transit-maintenance": 120_000,
  "traffic-live": 15 * 60_000,
  "traffic-maintenance": 2 * 3600_000,
  "traffic-predicted": 2 * 3600_000,
  "transit-proposal": 3600_000,
  "data-reload": 10 * 60_000,
  "ambient-publication": 24 * 3600_000,
  "link-current": 10 * 60_000,
  "clean-data": 10 * 60_000,
  "generation-link": 10 * 60_000,
  "system.update": 48 * 3600_000,
  // The host operator's `openmapx services update`; the agent has no such operation.
  "service.update": 15 * 60_000,
};
/** Future policies are budgets only; they register no executable operations. */
export function opsExecutionBudget(kind: string): { processMs: number; settlementMs: 30000 } {
  const policy = Object.hasOwn(OPS_KIND_POLICIES, kind)
    ? OPS_KIND_POLICIES[kind as OpsOperationKind]
    : undefined;
  const processMs =
    policy?.timeoutMs ?? (Object.hasOwn(futureBudgets, kind) ? futureBudgets[kind] : undefined);
  if (!processMs) throw Error("Unknown execution kind");
  return { processMs, settlementMs: OPS_SETTLEMENT_MS };
}
export function opsExecutionMaximumMs(kind: string): number {
  return ["artifactTransfer.import", "artifactTransfer.export"].includes(kind)
    ? OPS_MAX_EXECUTION_MS
    : opsExecutionBudget(kind).processMs;
}
export function executionFingerprint(input: {
  kind: string;
  operationFingerprint: string;
  deadlineAt: number;
  parent?: RetainedParentExecution;
}): string {
  return createHash("sha256")
    .update("openmapx-execution-v1\0")
    .update(canonicalJson({ version: 1, ...input }))
    .digest("hex");
}
function epoch(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
export function normalizeExecutionAdmission(input: {
  operationFingerprint: string;
  operationKey: string;
  kind: string;
  admittedAt: number;
  requestedDeadlineAt?: number;
  parent?: VerifiedParentExecution;
  deploymentBudgetMs?: number;
}): { admittedAt: number; deadlineAt: number; fingerprint: string } {
  const budget = opsExecutionBudget(input.kind).processMs;
  const deploymentBudget = input.deploymentBudgetMs ?? budget;
  if (
    !epoch(input.admittedAt) ||
    !/^[a-f0-9]{64}$/.test(input.operationFingerprint) ||
    !/^opk1_[A-Za-z0-9_-]{16,64}$/.test(input.operationKey) ||
    !Number.isSafeInteger(deploymentBudget) ||
    deploymentBudget <= 0 ||
    (input.requestedDeadlineAt !== undefined && !epoch(input.requestedDeadlineAt)) ||
    (input.parent &&
      (!verifiedParents.has(input.parent) || input.requestedDeadlineAt === undefined))
  )
    throw Error("Invalid execution admission");
  const deadlineAt = Math.min(
    input.requestedDeadlineAt ?? input.admittedAt + budget,
    input.parent?.deadlineAt ?? Infinity,
    input.admittedAt + Math.min(opsExecutionMaximumMs(input.kind), deploymentBudget),
  );
  if (!epoch(deadlineAt) || deadlineAt <= input.admittedAt)
    throw Error("Elapsed execution deadline");
  return {
    admittedAt: input.admittedAt,
    deadlineAt,
    fingerprint: executionFingerprint({
      kind: input.kind,
      operationFingerprint: input.operationFingerprint,
      deadlineAt,
      ...(input.parent ? { parent: input.parent } : {}),
    }),
  };
}

const apiAssertionSchema = z.strictObject({
  version: z.literal(1),
  apiJobId: z.uuid(),
  apiOwnerVersion: z.number().int().positive().safe(),
  parentOperationKey: z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/),
  parentFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  parentDeadlineAt: z.number().int().nonnegative().safe(),
  childOperationKey: z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/),
  childOperationFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  requestedDeadlineAt: z.number().int().nonnegative().safe(),
  attemptId: z.uuid(),
});
/** The API job a child operation belongs to, sent by the API over its own authenticated request. */
const apiParentAssertions = new WeakMap<object, Readonly<z.infer<typeof apiAssertionSchema>>>();
/** Source observation only: a parsed/restored parent cannot substitute for the
 * exact binding verified on this request. */
export function verifiedApiJobParentBinding(parent: VerifiedParentExecution | undefined) {
  const actual = parent && apiParentAssertions.get(parent);
  if (!actual) throw Error("Actual verified API job parent binding required");
  return actual;
}
export function verifyApiJobParentExecution(
  payload: string,
  child: { operationKey: string; operationFingerprint: string; requestedDeadlineAt?: number },
): VerifiedParentExecution {
  if (payload.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(payload))
    throw Error("Invalid parent assertion");
  const fields = apiAssertionSchema.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(payload, "base64url"))),
  );
  if (
    Buffer.from(JSON.stringify(fields)).toString("base64url") !== payload ||
    fields.childOperationKey !== child.operationKey ||
    fields.childOperationFingerprint !== child.operationFingerprint ||
    fields.requestedDeadlineAt !== child.requestedDeadlineAt
  )
    throw Error("Invalid parent binding");
  const parent = Object.freeze({
    issuer: "api" as const,
    apiJobId: fields.apiJobId,
    apiOwnerVersion: fields.apiOwnerVersion,
    operationKey: fields.parentOperationKey,
    fingerprint: fields.parentFingerprint,
    deadlineAt: fields.parentDeadlineAt,
    attemptId: fields.attemptId,
    assertionDigest: createHash("sha256").update(payload).digest("hex"),
  });
  verifiedParents.add(parent);
  apiParentAssertions.set(parent, Object.freeze(fields));
  return parent as VerifiedParentExecution;
}

export interface RetainedExecutionAdmission {
  executionVersion: 1;
  admittedAt: number;
  deadlineAt: number;
  operationFingerprint: string;
  fingerprint: string;
  requestedDeadlineAt?: number;
  parent?: RetainedParentExecution;
  deploymentBudgetMs: number;
}
/** Restart validation recomputes evidence; it never manufactures verified parent authority. */
export function validateRetainedExecutionAdmission(
  kind: string,
  input: RetainedExecutionAdmission,
): void {
  const budget = opsExecutionBudget(kind).processMs;
  const parent =
    input.parent === undefined ? undefined : retainedParentExecutionSchema.parse(input.parent);
  if (
    input.executionVersion !== 1 ||
    !epoch(input.admittedAt) ||
    !epoch(input.deadlineAt) ||
    !Number.isSafeInteger(input.deploymentBudgetMs) ||
    input.deploymentBudgetMs <= 0 ||
    input.deploymentBudgetMs > opsExecutionMaximumMs(kind) ||
    (input.requestedDeadlineAt !== undefined && !epoch(input.requestedDeadlineAt)) ||
    (parent && input.requestedDeadlineAt === undefined) ||
    input.deadlineAt <= input.admittedAt ||
    input.deadlineAt !==
      Math.min(
        input.requestedDeadlineAt ?? input.admittedAt + budget,
        parent?.deadlineAt ?? Infinity,
        input.admittedAt + input.deploymentBudgetMs,
      ) ||
    input.fingerprint !==
      executionFingerprint({
        kind,
        operationFingerprint: input.operationFingerprint,
        deadlineAt: input.deadlineAt,
        ...(parent ? { parent } : {}),
      })
  )
    throw Error("Invalid retained execution");
}
