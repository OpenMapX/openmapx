/**
 * The protocol has no backup restore: neither caller can name one, whatever
 * parameters an earlier agent accepted with it, and no result schema answers
 * for one. A restore replaces live data, so only the host operator's
 * `openmapx backup restore` runs it. The agent's restore test, a rehearsal in
 * a throwaway container, stays a `backup.verify` at level `restore`.
 */
import { describe, expect, it } from "vitest";
import {
  OPS_KIND_POLICIES,
  OPS_OPERATION_KINDS,
  OPS_RECEIVED_RESULT_SCHEMAS,
  OPS_RESULT_SCHEMAS,
  OpsContractError,
  type OpsRole,
  opsOperationSchema,
  parseOpsRequest,
} from "./contract";

const ROLES: readonly OpsRole[] = ["api", "data-manager"];
/** Every shape the removed `backup.restore` accepted, each valid then. */
const FORMER_RESTORES = [
  { kind: "backup.restore", backupId: "weekly" },
  { kind: "backup.restore", backupId: "weekly", stopRunning: true },
  { kind: "backup.restore", backupId: "weekly", serviceIds: ["postgis"], stopRunning: true },
  {
    kind: "backup.restore",
    backupId: "pre-update-20260823",
    serviceIds: ["postgis", "redis"],
    stopRunning: true,
    leaveStopped: true,
  },
] as const;

function request(operation: unknown) {
  return {
    version: 1,
    requestId: "ops1_0123456789abcdef",
    operationKey: "opk1_0123456789abcdef",
    issuedAt: "2026-08-23T18:00:00.000Z",
    expiresAt: "2026-08-23T18:00:20.000Z",
    operation,
  };
}

describe("a backup restore in the operations protocol", () => {
  it.each(
    ROLES.flatMap((role) =>
      FORMER_RESTORES.map((operation) => [role, JSON.stringify(operation), operation] as const),
    ),
  )("refuses a %s caller's %s as no operation at all", (role, _shape, operation) => {
    expect(() => parseOpsRequest(request(operation), { role })).toThrow(
      expect.objectContaining({ errorClass: "validation" }),
    );
    expect(() => parseOpsRequest(request(operation), { role })).toThrow(OpsContractError);
    expect(opsOperationSchema.safeParse(operation).success).toBe(false);
  });

  it("names no restore among the operations, their policies or their results", () => {
    expect(OPS_OPERATION_KINDS as readonly string[]).not.toContain("backup.restore");
    expect(Object.keys(OPS_KIND_POLICIES)).not.toContain("backup.restore");
    expect(Object.keys(OPS_RESULT_SCHEMAS)).not.toContain("backup.restore");
    expect(Object.keys(OPS_RECEIVED_RESULT_SCHEMAS)).not.toContain("backup.restore");
  });

  it("refuses a create or a verification carrying a restore's fields", () => {
    for (const operation of [
      { kind: "backup.create", backupId: "weekly", serviceIds: ["postgis"], stopRunning: true },
      { kind: "backup.create", backupId: "weekly", leaveStopped: true },
      {
        kind: "backup.verify",
        backupId: "weekly",
        level: "restore",
        manifestWithoutExpirySha256: "a".repeat(64),
        stopRunning: true,
      },
      { kind: "backup.delete", backupId: "weekly", serviceIds: ["postgis"] },
    ])
      for (const role of ROLES)
        expect(() => parseOpsRequest(request(operation), { role })).toThrow(OpsContractError);
  });

  it("still gives the API its restore test, create and delete, and data-manager none of them", () => {
    const kept = [
      {
        kind: "backup.verify",
        backupId: "weekly",
        level: "restore",
        manifestWithoutExpirySha256: "a".repeat(64),
      },
      { kind: "backup.verify", backupId: "weekly", level: "integrity" },
      {
        kind: "backup.create",
        backupId: "weekly",
        scope: { serviceIds: ["postgis"] },
        labels: { "openmapx.purpose": "pre-update" },
      },
      { kind: "backup.delete", backupId: "weekly" },
    ];
    for (const operation of kept) {
      expect(parseOpsRequest(request(operation), { role: "api" }).operation).toEqual(operation);
      expect(() => parseOpsRequest(request(operation), { role: "data-manager" })).toThrow(
        expect.objectContaining({ errorClass: "authorization" }),
      );
    }
  });
});
