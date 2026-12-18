import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { knownSettlement } from "../build-artifacts/lease-store";
import { canonicalJson } from "./canonical-json";
import type { ExecutionRef } from "./execution-ref";
import {
  negotiateHelperInterface,
  parseHelperInterfaceVersions,
  releaseLeaseSettlement,
} from "./release-helper-launch";
import { RELEASE_OUTCOMES } from "./release-helper-records";

const A = "0b6c3a7e-4f2d-4c1b-9a8e-5d7f6e3c2b1a";
const U = "6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b";
const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");
const child: ExecutionRef = {
  executor: "host-cli",
  principal: "host-cli",
  executionId: randomUUID(),
  operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
  operationFingerprint: "a".repeat(64),
  fingerprint: "b".repeat(64),
  deadlineAt: 24 * 3_600_000,
};

describe("the release-helper launch, version 1", () => {
  it("negotiates the highest common interface version over the exact label grammar", () => {
    expect(parseHelperInterfaceVersions("1,2")).toEqual([1, 2]);
    expect(parseHelperInterfaceVersions(" 1")).toEqual([]);
    expect(parseHelperInterfaceVersions("1, 2")).toEqual([]);
    expect(parseHelperInterfaceVersions("one")).toEqual([]);
    expect(parseHelperInterfaceVersions("0")).toEqual([]);
    expect(parseHelperInterfaceVersions("10000")).toEqual([]);
    expect(parseHelperInterfaceVersions(undefined)).toEqual([]);
    expect(parseHelperInterfaceVersions(null)).toEqual([]);
    expect(negotiateHelperInterface([1, 2], [1])).toBe(1);
    expect(negotiateHelperInterface([1, 2, 3], [3, 2])).toBe(3);
    expect(negotiateHelperInterface([2], [1])).toBeNull();
    expect(negotiateHelperInterface([1])).toBe(1);
  });

  it("settles every outcome known, with the outcome in the receipt", () => {
    for (const outcome of RELEASE_OUTCOMES) {
      const settlement = releaseLeaseSettlement(child, { updateId: U, attemptId: A, outcome });
      expect(knownSettlement(settlement)).toBe(true);
      expect(settlement.identity).toEqual(child);
      expect(settlement.publication).toBe("committed");
      expect(settlement.terminalReceiptDigest).toBe(
        sha256Hex(canonicalJson({ kind: "release-attempt", updateId: U, attemptId: A, outcome })),
      );
    }
    const outcomeOf = (outcome: (typeof RELEASE_OUTCOMES)[number]) =>
      releaseLeaseSettlement(child, { updateId: U, attemptId: A, outcome }).outcome;
    expect(RELEASE_OUTCOMES.map(outcomeOf)).toEqual([
      "committed",
      "contained",
      "contained",
      "committed",
      "committed",
      "committed",
    ]);
  });
});
