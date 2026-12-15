import { expect, it } from "vitest";
import type { OpsJobStatus } from "./contract";
import { controlTerminalReceiptDigest } from "./control-terminal-receipt";

const status: OpsJobStatus = {
  version: 1,
  operationId: "job1_abcdefghijklmnop",
  operationKey: "opk1_abcdefghijklmnop",
  kind: "release.resolve",
  resourceId: "daily",
  state: "succeeded",
  result: { releaseId: "daily" },
  admittedAt: 1,
  deadlineAt: 60001,
  fingerprint: "a".repeat(64),
  submittedAt: "2026-10-25T00:00:00.000Z",
  updatedAt: "2026-10-25T00:00:01.000Z",
};
it("binds exact safe terminal evidence while excluding observation-only timestamps", () => {
  expect(controlTerminalReceiptDigest({ ...status, updatedAt: "2026-10-26T00:00:00.000Z" })).toBe(
    controlTerminalReceiptDigest(status),
  );
  expect(controlTerminalReceiptDigest({ ...status, result: { releaseId: "different" } })).not.toBe(
    controlTerminalReceiptDigest(status),
  );
  expect(() =>
    controlTerminalReceiptDigest({ ...status, state: "running", result: undefined }),
  ).toThrow();
  // A key a later agent added is not part of the result as read.
  expect(
    controlTerminalReceiptDigest({
      ...status,
      result: { releaseId: "daily", unexpected: "secret" },
    }),
  ).toBe(controlTerminalReceiptDigest(status));
  expect(() => controlTerminalReceiptDigest({ ...status, result: { releaseId: 7 } })).toThrow();
  expect(() =>
    controlTerminalReceiptDigest({ ...status, version: 2 } as unknown as OpsJobStatus),
  ).toThrow();
});
