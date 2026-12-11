import {
  adminOverviewSchema,
  integrationAdminOperations,
  serviceAdminOperations,
} from "@openmapx/core/api-contracts";
import { expect, it } from "vitest";
import fixtures from "../../e2e/admin-fixtures.json";
import {
  createNotificationsFixture,
  NOTIFICATION_STATES,
  notificationState,
  notificationsOverview,
} from "../../e2e/admin-notifications-fixtures.mts";

it("offers the notifications page states", () => {
  expect(NOTIFICATION_STATES).toEqual([
    "email-only",
    "webhook",
    "test-sent",
    "test-failed",
    "delivery-failing",
    "mail-not-configured",
  ]);
  expect(notificationState(undefined)).toBe("email-only");
  expect(() => notificationState("typo")).toThrow("FIXTURE_NOTIFICATIONS_STATE");
});

it.each(NOTIFICATION_STATES)("answers %s with contract-valid settings and results", (state) => {
  const fixture = createNotificationsFixture(state, fixtures["/api/admin/settings"]);
  const settings = serviceAdminOperations.getAdminSettings.responses[200].schema.parse(
    fixture("/api/admin/settings", "GET")?.body,
  );
  // The other groups, such as the backups the Backups page reads, stay as they were.
  expect(settings.groups.map((group) => group.id)).toEqual([
    ...fixtures["/api/admin/settings"].groups.map((group) => group.id),
    "operations",
  ]);
  const operations = settings.groups.find((group) => group.id === "operations");
  expect(operations?.settings.map((setting) => setting.key)).toEqual([
    "operations.notifySeverity",
    "operations.notifyEmail",
    "operations.notifyWebhookUrl",
    "operations.watchdog",
  ]);
  const webhook = operations?.settings.find((s) => s.key === "operations.notifyWebhookUrl");
  expect(webhook?.secret).toBe(true);
  expect(["", "***"]).toContain(webhook?.value);
  expect(operations?.notices ?? []).toEqual(
    state === "mail-not-configured" ? ["mail-not-configured"] : [],
  );
  const result =
    integrationAdminOperations.testAdminAttentionNotification.responses[200].schema.parse(
      fixture("/api/admin/attention/test-notification", "POST")?.body,
    );
  if (state === "test-sent") expect(result).toEqual({ email: "sent", webhook: "sent" });
  if (state === "test-failed") expect(result.webhook).toBe("failed");
  if (webhook?.value === "") expect(result.webhook).toBe("skipped");

  const overview = adminOverviewSchema.parse(
    notificationsOverview(state, fixtures["/api/admin/overview"]),
  );
  expect(
    overview.attention.some((item) => item.key.startsWith("notification-delivery-failing:")),
  ).toBe(state === "delivery-failing");
});

it("leaves other requests to the existing fixtures", () => {
  const fixture = createNotificationsFixture("webhook", fixtures["/api/admin/settings"]);
  expect(fixture("/api/admin/settings", "PATCH")).toBeUndefined();
  expect(fixture("/api/admin/attention", "GET")).toBeUndefined();
});
