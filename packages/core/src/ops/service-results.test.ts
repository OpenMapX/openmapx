import { describe, expect, it } from "vitest";
import { createServiceBatchResult, serviceBatchResultSchema } from "./service-results";

describe("service batch evidence", () => {
  it("keeps unknown attempted targets separate from skipped targets", () => {
    expect(createServiceBatchResult(["alpha", "beta"], ["alpha"], [], [])).toEqual({
      outcome: "partial",
      completedServiceIds: ["alpha"],
      failedServiceIds: [],
      skippedServiceIds: [],
    });
  });
  it("rejects unadmitted, duplicate, overlapping and falsely successful results", () => {
    expect(() => createServiceBatchResult(["alpha"], ["beta"], [], [])).toThrow();
    expect(() => createServiceBatchResult(["alpha"], ["alpha"], ["alpha"], [])).toThrow();
    expect(() => createServiceBatchResult(["alpha", "alpha"], ["alpha"], [], [])).toThrow();
    expect(
      serviceBatchResultSchema.safeParse({
        outcome: "success",
        completedServiceIds: [],
        failedServiceIds: [],
        skippedServiceIds: [],
      }).success,
    ).toBe(false);
    expect(
      serviceBatchResultSchema.safeParse({
        outcome: "success",
        completedServiceIds: ["alpha"],
        failedServiceIds: ["beta"],
        skippedServiceIds: [],
      }).success,
    ).toBe(false);
  });
});
