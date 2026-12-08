import { describe, expect, it } from "vitest";
import { OPS_KIND_POLICIES } from "./contract";
import {
  normalizeExecutionAdmission,
  opsExecutionBudget,
  opsExecutionMaximumMs,
  verifiedApiJobParentBinding,
  verifyApiJobParentExecution,
} from "./execution-identity";
import {
  CONFIGURATION_MAINTENANCE_BUDGET_MS,
  RELEASE_MAINTENANCE_BUDGET_MS,
} from "./release-helper-records";

const admittedAt = 1_000_000;
const base = {
  kind: "service.build",
  operationKey: "opk1_abcdefghijklmnop",
  operationFingerprint: "a".repeat(64),
  admittedAt,
};
describe("immutable execution admission", () => {
  it("defaults each admission's deadline to its kind's own budget, capped by the deployment", () => {
    const kinds = Object.entries(OPS_KIND_POLICIES);
    expect(kinds.length).toBeGreaterThan(0);
    for (const [kind, policy] of kinds) {
      expect(opsExecutionBudget(kind)).toEqual({
        processMs: policy.timeoutMs,
        settlementMs: 30_000,
      });
      expect(normalizeExecutionAdmission({ ...base, kind }).deadlineAt).toBe(
        admittedAt + policy.timeoutMs,
      );
    }
    expect(
      normalizeExecutionAdmission({
        ...base,
        kind: "artifactTransfer.import",
        requestedDeadlineAt: admittedAt + 8 * 24 * 3600_000,
        deploymentBudgetMs: 7 * 24 * 3600_000,
      }).deadlineAt,
    ).toBe(admittedAt + 7 * 24 * 3600_000);
  });
  it("normalizes from original admission, body, deadline and parent, never today's clock", () => {
    const first = normalizeExecutionAdmission(base);
    expect(first.deadlineAt).toBe(admittedAt + opsExecutionBudget("service.build").processMs);
    expect(normalizeExecutionAdmission(base)).toEqual(first);
    expect(
      normalizeExecutionAdmission({ ...base, requestedDeadlineAt: first.deadlineAt + 1 }),
    ).toEqual(first);
    expect(
      normalizeExecutionAdmission({ ...base, requestedDeadlineAt: first.deadlineAt - 1 })
        .fingerprint,
    ).not.toBe(first.fingerprint);
    expect(normalizeExecutionAdmission({ ...base, deploymentBudgetMs: 100 }).deadlineAt).toBe(
      admittedAt + 100,
    );
    expect(() =>
      normalizeExecutionAdmission({ ...base, requestedDeadlineAt: admittedAt }),
    ).toThrow();
  });
  it("clamps a late child to the authenticated parent and rejects invented authority", () => {
    const fields = {
      version: 1,
      apiJobId: "123e4567-e89b-42d3-a456-426614174000",
      apiOwnerVersion: 1,
      parentOperationKey: "opk1_parentabcdefghij",
      parentFingerprint: "b".repeat(64),
      parentDeadlineAt: admittedAt + 100,
      childOperationKey: base.operationKey,
      childOperationFingerprint: base.operationFingerprint,
      requestedDeadlineAt: admittedAt + 1000,
      attemptId: "123e4567-e89b-42d3-a456-426614174001",
    };
    const assertion = Buffer.from(JSON.stringify(fields)).toString("base64url");
    const parent = verifyApiJobParentExecution(assertion, {
      operationKey: base.operationKey,
      operationFingerprint: base.operationFingerprint,
      requestedDeadlineAt: fields.requestedDeadlineAt,
    });
    expect(verifiedApiJobParentBinding(parent)).toEqual(fields);
    expect(Object.isFrozen(verifiedApiJobParentBinding(parent))).toBe(true);
    expect(() => verifiedApiJobParentBinding({ ...parent })).toThrow(
      "Actual verified API job parent binding required",
    );
    const result = normalizeExecutionAdmission({
      ...base,
      requestedDeadlineAt: fields.requestedDeadlineAt,
      parent,
    });
    expect(result.deadlineAt).toBe(admittedAt + 100);
    expect(() => normalizeExecutionAdmission({ ...base, parent })).toThrow();
    expect(() =>
      normalizeExecutionAdmission({ ...base, parent: { deadlineAt: admittedAt + 10 } as never }),
    ).toThrow();
    expect(() =>
      verifyApiJobParentExecution(assertion, {
        operationKey: base.operationKey,
        operationFingerprint: base.operationFingerprint,
        requestedDeadlineAt: fields.requestedDeadlineAt + 1,
      }),
    ).toThrow();
  });
  it("admits a 26-hour release root and pins the kind maximum", () => {
    const h = 3_600_000;
    // A lower value makes every later agent refuse a root an earlier agent admitted.
    expect(opsExecutionMaximumMs("configurationMaintenance.prepare")).toBe(
      RELEASE_MAINTENANCE_BUDGET_MS,
    );
    expect(
      normalizeExecutionAdmission({
        ...base,
        kind: "configurationMaintenance.prepare",
        admittedAt: 0,
        requestedDeadlineAt: 26 * h,
        deploymentBudgetMs: OPS_KIND_POLICIES["configurationMaintenance.prepare"].timeoutMs,
      }).deadlineAt,
    ).toBe(26 * h);
    expect(
      normalizeExecutionAdmission({
        ...base,
        kind: "configurationMaintenance.prepare",
        admittedAt: 0,
        requestedDeadlineAt: CONFIGURATION_MAINTENANCE_BUDGET_MS,
      }).deadlineAt,
    ).toBe(h);
  });
  it("admits 26-hour finish and revert roots and pins their kind maxima", () => {
    const h = 3_600_000;
    const apiParent = (deadlineAt: number) => {
      const fields = {
        version: 1,
        apiJobId: "123e4567-e89b-42d3-a456-426614174000",
        apiOwnerVersion: 1,
        parentOperationKey: "opk1_parentabcdefghij",
        parentFingerprint: "b".repeat(64),
        parentDeadlineAt: deadlineAt,
        childOperationKey: base.operationKey,
        childOperationFingerprint: base.operationFingerprint,
        requestedDeadlineAt: 26 * h,
        attemptId: "123e4567-e89b-42d3-a456-426614174001",
      };
      return verifyApiJobParentExecution(
        Buffer.from(JSON.stringify(fields)).toString("base64url"),
        {
          operationKey: base.operationKey,
          operationFingerprint: base.operationFingerprint,
          requestedDeadlineAt: fields.requestedDeadlineAt,
        },
      );
    };
    for (const kind of ["release.finish", "release.revert"] as const) {
      // A lower value makes every later agent refuse a root an earlier agent admitted.
      expect(opsExecutionMaximumMs(kind)).toBe(RELEASE_MAINTENANCE_BUDGET_MS);
      expect(
        normalizeExecutionAdmission({
          ...base,
          kind,
          admittedAt: 0,
          requestedDeadlineAt: 26 * h,
          parent: apiParent(48 * h),
        }).deadlineAt,
      ).toBe(26 * h);
    }
  });
});
