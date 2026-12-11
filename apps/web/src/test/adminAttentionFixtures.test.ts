import {
  adminAttentionListSchema,
  adminOverviewSchema,
  attentionHealth,
} from "@openmapx/core/api-contracts";
import { expect, it } from "vitest";
import { ATTENTION_STATES, createAttentionFixture } from "../../e2e/admin-attention-fixtures.mts";
import fixtures from "../../e2e/admin-fixtures.json";

it("offers empty, mixed, acknowledged, critical, many and operations attention states", () => {
  expect(ATTENTION_STATES).toEqual([
    "empty",
    "mixed",
    "acknowledged",
    "critical",
    "many",
    "operations",
  ]);
});
it.each([undefined, "empty", "mixed", "acknowledged", "critical", "many", "operations"])(
  "keeps overview and bell consistent in %s",
  (state) => {
    const fixture = createAttentionFixture(state, fixtures["/api/admin/overview"]);
    const list = adminAttentionListSchema.parse(fixture("/api/admin/attention", "GET")?.body);
    const overview = adminOverviewSchema.parse(fixture("/api/admin/overview", "GET")?.body);
    expect(overview.attention).toEqual(list.items);
    expect(overview.systemHealth).toEqual(attentionHealth(list.items));
    if (state === "empty") expect(list.items).toHaveLength(0);
    if (state === "many") expect(list.items.length).toBeGreaterThan(8);
    if (state === "mixed") expect(new Set(list.items.map((item) => item.severity)).size).toBe(3);
    if (state === "acknowledged") expect(list.items.some((item) => item.acknowledgedAt)).toBe(true);
    if (state === "critical") expect(overview.systemHealth.status).toBe("down");
  },
);
it("acknowledges condition items and removes acknowledged notices on both reads", () => {
  const fixture = createAttentionFixture("mixed", fixtures["/api/admin/overview"]);
  const before = adminAttentionListSchema.parse(fixture("/api/admin/attention", "GET")?.body).items;
  for (const item of before)
    expect(
      fixture(`/api/admin/attention/${encodeURIComponent(item.key)}/acknowledge`, "POST")?.status,
    ).toBe(204);
  const after = adminAttentionListSchema.parse(fixture("/api/admin/attention", "GET")?.body).items;
  expect(after.length).toBeLessThan(before.length);
  expect(after.every((item) => item.acknowledgedAt !== null)).toBe(true);
  expect(adminOverviewSchema.parse(fixture("/api/admin/overview", "GET")?.body).attention).toEqual(
    after,
  );
  expect(fixture("/api/admin/attention/unknown/acknowledge", "POST")?.status).toBe(404);
});
it("refuses an unknown fixture state", () => {
  expect(() => createAttentionFixture("typo", fixtures["/api/admin/overview"])).toThrow(
    "FIXTURE_ATTENTION_STATE",
  );
});
