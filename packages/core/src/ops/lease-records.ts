import z from "zod/v4";
import { controlOriginSchema } from "./control-root-key";
import { executionRefSchema } from "./execution-ref";

/** Target leases as the agent's store records them; plain data only. */
export const leaseTargetsSchema = z
  .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/))
  .min(1)
  .max(256)
  .refine(
    (targets) => targets.every((id, index) => index === 0 || (targets[index - 1] ?? id) < id),
    "Targets must be sorted and unique",
  );
export const leaseSettlementSchema = z.strictObject({
  identity: executionRefSchema,
  outcome: z.enum(["contained", "committed", "failed_without_effect", "unknown"]),
  publication: z.enum(["not_started", "committed", "unknown"]),
  terminalReceiptDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type LeaseSettlement = z.infer<typeof leaseSettlementSchema>;
/** The roles a child may be delegated to. */
export const LEASE_RECIPIENTS = [
  "fixed-cli",
  "data-manager",
  "ops-agent",
  "configuration-helper",
  "release-helper",
] as const;
export type LeaseRecipient = (typeof LEASE_RECIPIENTS)[number];
const nodeStateSchema = z.enum(["held", "cancel_pending", "recovery_required", "settled"]);
/** A child as its issuer records it, before it starts. */
export const leaseChildIntentSchema = z.strictObject({
  key: z.uuid(),
  /** The child that issued this one, or null for the owner. */
  parentKey: z.uuid().nullable(),
  parent: executionRefSchema,
  execution: executionRefSchema,
  kind: z.string().min(1).max(128),
  phase: z.string().min(1).max(64),
  recipient: z.enum(LEASE_RECIPIENTS),
  targets: leaseTargetsSchema,
  /** The root the issuer descends from; a child the recipient admits inherits it. */
  origin: controlOriginSchema.optional(),
  /**
   * What the issuer prepared for the recipient to act on, such as the transit
   * candidate data-manager staged for the agent. The recipient re-checks it
   * against the files before any effect.
   */
  evidence: z
    .record(z.string(), z.unknown())
    .refine((value) => JSON.stringify(value).length <= 8192, "Evidence too large")
    .optional(),
});
export type LeaseChildIntent = z.infer<typeof leaseChildIntentSchema>;
export const leaseChildSchema = leaseChildIntentSchema.extend({
  /** Set when the recipient took the child over; an unadopted child never started. */
  adopted: z.boolean(),
  state: nodeStateSchema,
  settlement: leaseSettlementSchema.optional(),
});
export type LeaseChild = z.infer<typeof leaseChildSchema>;
export const leaseRecordSchema = z.strictObject({
  leaseId: z.uuid(),
  owner: executionRefSchema,
  ownerKind: z.string().min(1).max(128),
  targets: leaseTargetsSchema,
  state: nodeStateSchema,
  settlement: leaseSettlementSchema.optional(),
  children: z.array(leaseChildSchema).max(64),
  createdAt: z.number().int().nonnegative().safe(),
});
export type LeaseRecord = z.infer<typeof leaseRecordSchema>;

/**
 * A lease as `leases.json` holds it, which a later release may have written:
 * unknown fields are kept at every level, and a closed value this release does
 * not know is read as a bounded string. Such a node is never held or settled
 * known, so it keeps its targets; a child whose origin this release cannot
 * verify is never adopted or settled known either. What a writer adds is
 * checked with the strict schemas above.
 */
const storedValue = z.string().min(1).max(128);
const storedExecutionRefSchema = z
  .looseObject({
    executor: storedValue,
    principal: storedValue,
    executionId: z.string().max(128),
    operationKey: executionRefSchema.shape.operationKey,
    operationFingerprint: executionRefSchema.shape.operationFingerprint,
    fingerprint: executionRefSchema.shape.fingerprint,
    deadlineAt: executionRefSchema.shape.deadlineAt,
  })
  .refine((x) =>
    x.executor === "ops-agent"
      ? /^job1_[A-Za-z0-9_-]{16,64}$/.test(x.executionId)
      : x.executor === "data-manager" || x.executor === "host-cli"
        ? z.uuid().safeParse(x.executionId).success
        : true,
  );
export type StoredExecutionRef = z.infer<typeof storedExecutionRefSchema>;
const storedSettlementSchema = z.looseObject({
  identity: storedExecutionRefSchema,
  outcome: storedValue,
  publication: storedValue,
  terminalReceiptDigest: leaseSettlementSchema.shape.terminalReceiptDigest,
});
export type StoredLeaseSettlement = z.infer<typeof storedSettlementSchema>;
/** A child's origin as stored; only one that passes `controlOriginSchema` is adopted or inherited. */
const storedOriginSchema = z.looseObject({
  version: z.number().int().positive(),
  rootKey: z.string().max(128),
  issuer: storedValue,
  notAfter: z.number().int().positive().safe(),
});
const storedChildSchema = z.looseObject({
  key: z.uuid(),
  parentKey: z.uuid().nullable(),
  parent: storedExecutionRefSchema,
  execution: storedExecutionRefSchema,
  kind: storedValue,
  phase: storedValue,
  recipient: storedValue,
  targets: leaseTargetsSchema,
  origin: storedOriginSchema.optional(),
  evidence: leaseChildIntentSchema.shape.evidence,
  adopted: z.boolean(),
  state: storedValue,
  settlement: storedSettlementSchema.optional(),
});
export type StoredLeaseChild = z.infer<typeof storedChildSchema>;
export const leaseStoreRecordSchema = z.looseObject({
  leaseId: z.uuid(),
  owner: storedExecutionRefSchema,
  ownerKind: storedValue,
  targets: leaseTargetsSchema,
  state: storedValue,
  settlement: storedSettlementSchema.optional(),
  children: z.array(storedChildSchema).max(64),
  createdAt: z.number().int().nonnegative().safe(),
});
export type StoredLeaseRecord = z.infer<typeof leaseStoreRecordSchema>;
/**
 * What a lease record this release cannot read must still have to be kept:
 * its id, its targets and its owner's deadline. Such a record is read as a
 * lease in state {@link UNREADABLE_LEASE_STATE}, never held or settled, so its
 * targets stay fenced; it is written back as it was read.
 */
export const unreadableLeaseRecordSchema = z.looseObject({
  leaseId: z.uuid(),
  owner: z.looseObject({ deadlineAt: z.number().int().nonnegative().safe() }),
  targets: leaseTargetsSchema,
});
export const UNREADABLE_LEASE_STATE = "unreadable";
/** The node states this release knows; any other is neither held nor settled. */
export const LEASE_NODE_STATES: readonly string[] = nodeStateSchema.options;
/** Whether a stored child's origin, if it has one, is one this release can verify. */
export function recognisedLeaseOrigin(node: { origin?: unknown }): boolean {
  return node.origin === undefined || controlOriginSchema.safeParse(node.origin).success;
}

const holderSchema = leaseRecordSchema.pick({
  leaseId: true,
  owner: true,
  ownerKind: true,
  state: true,
});

/** What data-manager asks the agent to do with its leases, and with the children it runs. */
export const leaseOperationSchemas = [
  z.strictObject({
    kind: z.literal("lease.acquire"),
    owner: executionRefSchema,
    ownerKind: z.string().min(1).max(128),
    targets: leaseTargetsSchema,
  }),
  z.strictObject({ kind: z.literal("lease.read"), leaseId: z.uuid() }),
  z.strictObject({
    kind: z.literal("lease.update"),
    leaseId: z.uuid(),
    action: z.discriminatedUnion("action", [
      z.strictObject({ action: z.literal("delegate"), child: leaseChildIntentSchema }),
      z.strictObject({
        action: z.literal("settle"),
        key: z.uuid().nullable(),
        settlement: leaseSettlementSchema,
      }),
      z.strictObject({ action: z.literal("cancel"), key: z.uuid().nullable() }),
      z.strictObject({ action: z.literal("release") }),
    ]),
  }),
] as const;
export const leaseResultSchemas = {
  "lease.acquire": z.discriminatedUnion("outcome", [
    z.strictObject({ outcome: z.literal("acquired"), lease: leaseRecordSchema }),
    z.strictObject({ outcome: z.literal("busy"), target: z.string(), holder: holderSchema }),
  ]),
  "lease.read": z.strictObject({ lease: leaseRecordSchema.nullable() }),
  "lease.update": z.strictObject({ lease: leaseRecordSchema.nullable() }),
} as const;
