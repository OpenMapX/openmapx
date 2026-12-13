import { describe, expect, it } from "vitest";
import { OpsContractError, parseOpsRequest } from "./contract";
import { standaloneInventoryEntrySchema } from "./standalone-integrations";

const request = (operation: unknown) => ({
  version: 1,
  requestId: "ops1_abcdefghijklmnop",
  operationKey: "opk1_abcdefghijklmnop",
  issuedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 30000).toISOString(),
  operation,
});
const digest = "a".repeat(64);
const uuid = "91a78b3e-208b-4ba4-9ddf-870fbdf1da22";

describe("the retired standalone integration installer", () => {
  it.each([
    { kind: "integration.inventory" },
    {
      kind: "integration.inspectOwnership",
      integrationId: "fixture",
      expectedContentDigest: digest,
      ownerId: "admin",
      operationId: uuid,
    },
    { kind: "integration.remove", transactionId: uuid, expectedContentDigest: digest },
    {
      kind: "integration.inspectInstall",
      ownerId: "admin",
      source: { kind: "uploaded-artifact", stageId: uuid, expectedSha256: digest },
    },
    {
      kind: "integration.install",
      ownerId: "admin",
      inspectionId: uuid,
      expectedContentDigest: digest,
      operationId: uuid,
    },
    {
      kind: "integration.settle",
      transactionId: uuid,
      decision: "commit",
      expectedContentDigest: digest,
    },
    {
      kind: "artifactTransfer.create",
      ownerId: "admin",
      purpose: "integration-artifact",
      direction: "upload",
      operationKey: "opk1_abcdefghijklmnop",
    },
    {
      kind: "artifactTransfer.claim",
      stageId: uuid,
      ownerId: "admin",
      purpose: "integration-artifact",
      use: "inspect-integration",
      identity: {
        executionId: "job1_abcdefghijklmnop",
        operationKey: "opk1_abcdefghijklmnop",
        fingerprint: digest,
        executionDeadlineAt: "2026-10-29T00:00:00.000Z",
      },
      expectedSha256: digest,
    },
  ])("refuses $kind to both roles", (operation) => {
    for (const role of ["api", "data-manager"] as const)
      expect(() => parseOpsRequest(request(operation), { role })).toThrow(OpsContractError);
  });

  it("keeps the inventory entry that admin listings and migrations report", () => {
    const entry = {
      integrationId: "fixture",
      version: "1.0.0",
      contentDigest: digest,
      denialReason: null,
      ownership: "standalone",
      extensionId: null,
      provenance: "artifact",
      removable: true,
    };
    expect(standaloneInventoryEntrySchema.parse(entry)).toEqual(entry);
  });
});
