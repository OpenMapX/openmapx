import { describe, expect, it } from "vitest";
import { type AttentionItem, attentionBadge, attentionHealth } from "./attention";

function item(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    key: "a",
    severity: "warning",
    source: "operations",
    title: "Synthetic item",
    detail: null,
    action: null,
    clearance: "acknowledge",
    acknowledgedAt: null,
    raisedAt: "2026-11-25T00:00:00.000Z",
    updatedAt: "2026-11-25T00:00:00.000Z",
    ...overrides,
  };
}

describe("attentionHealth", () => {
  it("derives health from condition items and unacknowledged acknowledge items, ignoring info", () => {
    expect(attentionHealth([])).toEqual({ status: "pass", unhealthyCount: 0 });
    expect(attentionHealth([item({ severity: "info" })])).toEqual({
      status: "pass",
      unhealthyCount: 0,
    });
    expect(
      attentionHealth([
        item({
          severity: "warning",
          acknowledgedAt: "2026-11-25T00:00:00Z",
          clearance: "condition",
        }),
      ]),
    ).toEqual({ status: "degraded", unhealthyCount: 1 });
    expect(
      attentionHealth([item({ severity: "warning" }), item({ key: "b", severity: "critical" })]),
    ).toEqual({ status: "down", unhealthyCount: 2 });
  });

  it("leaves out an acknowledge item that was acknowledged, as the stored list does", () => {
    expect(
      attentionHealth([
        item({ severity: "critical", acknowledgedAt: "2026-11-25T00:00:00Z" }),
        item({ key: "b", severity: "info", clearance: "condition" }),
      ]),
    ).toEqual({ status: "pass", unhealthyCount: 0 });
  });
});

describe("attentionBadge", () => {
  it("badges only unacknowledged warnings and criticals", () => {
    expect(
      attentionBadge([
        item({ severity: "critical", acknowledgedAt: "x" }),
        item({ key: "w", severity: "warning" }),
        item({ key: "i", severity: "info" }),
      ]),
    ).toEqual({ count: 1, color: "warning" });
  });

  it("colours by the highest severity and stays empty without one", () => {
    expect(
      attentionBadge([item({ severity: "warning" }), item({ key: "c", severity: "critical" })]),
    ).toEqual({ count: 2, color: "error" });
    expect(attentionBadge([item({ severity: "info" })])).toEqual({ count: 0, color: null });
    expect(
      attentionBadge([item({ severity: "critical", clearance: "condition", acknowledgedAt: "x" })]),
    ).toEqual({ count: 0, color: null });
  });
});
