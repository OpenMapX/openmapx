/**
 * The protocol has no release mutation: neither caller can name a release
 * download, finish or revert, and a prepared candidate cannot carry a release
 * selection or a converge into a configuration maintenance. Releases are
 * applied, finished and reverted by the host operator's CLI only.
 */
import { describe, expect, it } from "vitest";
import {
  platformConfigurationIntentSchema,
  prepareConfigurationCandidate,
  preparedConfigurationRecordSchema,
} from "./configuration-preparation";
import {
  OPS_KIND_POLICIES,
  OPS_OPERATION_KINDS,
  OpsContractError,
  type OpsRole,
  opsOperationSchema,
  parseOpsRequest,
} from "./contract";

const updateId = "0b7f8a1e-2d4c-4b6a-9e3f-1a2b3c4d5e6f";
const FORGED_RELEASE_OPERATIONS = [
  {
    kind: "release.images.pull",
    releaseId: "1.2.0",
    manifestDigest: "a".repeat(64),
  },
  { kind: "release.finish", updateId },
  { kind: "release.revert", updateId },
] as const;
const ROLES: readonly OpsRole[] = ["api", "data-manager"];

function request(operation: unknown, extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    requestId: "ops1_0123456789abcdef",
    operationKey: "opk1_0123456789abcdef",
    issuedAt: "2026-08-23T18:00:00.000Z",
    expiresAt: "2026-08-23T18:00:20.000Z",
    operation,
    ...extra,
  };
}

const sourceRevision = "55555555-5555-4555-8555-555555555555";
/** A genuine platform change as the API retains it: no release and no converge. */
const platformIntent = {
  version: 1,
  sourceSnapshot: { revisionId: null, sourceRevision, services: [] },
  handoffId: "66666666-6666-4666-8666-666666666666",
  previewId: "77777777-7777-4777-8777-777777777777",
  previewFingerprint: "7".repeat(64),
  authPolicyRevision: "8".repeat(64),
  sourceRevision,
  expectedCurrentRevisionId: null,
  configuration: { version: 1 },
  affectedServiceIds: [],
  expectedDesiredRowVersion: null,
  confirmations: {
    domain: false,
    dnsTls: false,
    oauth: false,
    passkeys: false,
    alternateLogin: false,
  },
} as const;
const FORGED_INTENTS = [
  ["a release selection", { release: { releaseId: "1.2.0", manifestDigest: "a".repeat(64) } }],
  ["a converge", { converge: true }],
] as const;

const payload = { domain: "maps.example.test", serviceConfigs: [], serviceSecrets: [] };
const prepared = prepareConfigurationCandidate({
  role: "api",
  operationKey: "opk1_0123456789abcdef",
  payload,
  issuedAtMs: Date.parse("2026-08-24T08:00:00.000Z"),
  nonce: "nonce_0123456789abcdef",
  operationForRevision: (revisionId, payloadDigest) => ({
    kind: "stack.render",
    revisionId,
    payloadDigest,
    expectedCurrentRevisionId: null,
    expectedSourceRevision: sourceRevision,
    coordinatorMode: "ensure-running",
  }),
});
function candidate(intent: Record<string, unknown>) {
  return {
    version: 1,
    candidateId: "22222222-2222-4222-8222-222222222222",
    operationKey: "opk1_0123456789abcdef",
    operation: prepared.operation,
    sourceFingerprint: "a".repeat(64),
    expectedSourceRevision: sourceRevision,
    snapshot: prepared.snapshot,
    payload,
    privateOverlay: {},
    apiJobId: "33333333-3333-4333-8333-333333333333",
    actorId: "admin",
    parentOperationKey: "opk1_0123456789abcdef",
    parentFingerprint: "a".repeat(64),
    parentDeadlineAt: 1,
    affectedServiceIds: [],
    apiFollowUp: "platform-apply",
    privatePlatformIntent: intent,
    maintenanceId: "11111111-1111-4111-8111-111111111111",
    prepareOperationKey: "opk1_0123456789abcdeg",
  };
}

describe("release mutations in the operations protocol", () => {
  it.each(
    ROLES.flatMap((role) =>
      FORGED_RELEASE_OPERATIONS.map((operation) => [role, operation.kind, operation] as const),
    ),
  )("refuses a %s caller's %s request before anything else", (role, _kind, operation) => {
    expect(() => parseOpsRequest(request(operation), { role })).toThrow(OpsContractError);
    expect(opsOperationSchema.safeParse(operation).success).toBe(false);
  });

  it("names no release mutation among the operations any caller may request", () => {
    for (const { kind } of FORGED_RELEASE_OPERATIONS) {
      expect(OPS_OPERATION_KINDS as readonly string[]).not.toContain(kind);
      expect(Object.keys(OPS_KIND_POLICIES)).not.toContain(kind);
    }
  });

  it.each(ROLES)("keeps the %s caller's release reads to its own role", (role) => {
    for (const operation of [
      { kind: "release.resolve" },
      { kind: "release.inspect" },
      { kind: "release.status" },
      { kind: "release.status", updateId },
    ]) {
      if (role === "api")
        expect(parseOpsRequest(request(operation), { role }).operation).toEqual(operation);
      else
        expect(() => parseOpsRequest(request(operation), { role })).toThrow(
          expect.objectContaining({ errorClass: "authorization" }),
        );
    }
  });
});

describe("a disguised release or converge in a platform candidate", () => {
  it("keeps a genuine platform change", () => {
    expect(platformConfigurationIntentSchema.safeParse(platformIntent).success).toBe(true);
    expect(preparedConfigurationRecordSchema.safeParse(candidate(platformIntent)).success).toBe(
      true,
    );
    const retain = { kind: "configuration.candidate.retain", record: candidate(platformIntent) };
    expect(parseOpsRequest(request(retain), { role: "api" }).operation.kind).toBe(
      "configuration.candidate.retain",
    );
  });

  it.each(FORGED_INTENTS)(
    "refuses %s in the intent, the record and the retain request",
    (_name, extra) => {
      const intent = { ...platformIntent, ...extra };
      expect(platformConfigurationIntentSchema.safeParse(intent).success).toBe(false);
      expect(preparedConfigurationRecordSchema.safeParse(candidate(intent)).success).toBe(false);
      for (const role of ROLES)
        expect(() =>
          parseOpsRequest(
            request({ kind: "configuration.candidate.retain", record: candidate(intent) }),
            { role },
          ),
        ).toThrow(OpsContractError);
    },
  );
});
