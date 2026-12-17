import { describe, expect, it } from "vitest";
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
