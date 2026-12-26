import { describe, expect, it } from "vitest";
import { createSweepHarness } from "../../__tests__/sweep-harness";
import type { NotificationSettings } from "../../attention-notifications";
import { createNotificationProbe, notificationReadings } from "../notification-probes";

const KEY = "notifications-unconfigured";
const recipients = [{ userId: "a", email: "a@example.net" }];
const settings: NotificationSettings = {
  severity: "warning",
  email: true,
  webhookUrl: null,
  mailConfigured: true,
};

describe("notificationReadings", () => {
  it("is bad only when notifications are on and no channel can deliver", () => {
    const kind = (over: Partial<NotificationSettings>, reached = recipients) =>
      notificationReadings({ ...settings, ...over }, reached)[0]?.kind;
    expect(kind({})).toBe("good");
    expect(kind({ mailConfigured: false })).toBe("bad");
    expect(kind({ email: false })).toBe("bad");
    expect(kind({ mailConfigured: false, webhookUrl: "https://ntfy.example/t" })).toBe("good");
    expect(kind({}, [])).toBe("bad");
    expect(kind({ webhookUrl: "https://ntfy.example/t" }, [])).toBe("good");
    expect(kind({ email: false, severity: "critical" })).toBe("bad");
    expect(kind({ email: false, mailConfigured: false, severity: "off" })).toBe("good");
  });

  it("raises an info condition item after one reading and clears after one", () => {
    expect(notificationReadings({ ...settings, mailConfigured: false }, recipients)).toEqual([
      {
        key: KEY,
        kind: "bad",
        rule: { raiseAfter: 1, clearAfter: 1 },
        item: {
          key: KEY,
          severity: "info",
          source: "operations",
          code: KEY,
          params: {},
          title: "No notification channel can reach an administrator",
          action: { label: "Open settings", href: "/admin/settings/notifications" },
        },
      },
    ]);
  });
});

describe("createNotificationProbe", () => {
  it("raises the item when nothing can deliver and resolves it once a webhook is set", async () => {
    let current: NotificationSettings = { ...settings, mailConfigured: false };
    const probe = createNotificationProbe({
      settings: async () => current,
      recipients: async () => recipients,
    });
    expect(probe.prefixes).toEqual([KEY]);
    const harness = createSweepHarness();
    await harness.run([probe]);
    expect(harness.raised).toEqual([expect.objectContaining({ key: KEY, severity: "info" })]);
    current = { ...current, webhookUrl: "https://ntfy.example/t" };
    await harness.run([probe]);
    expect(harness.resolved).toEqual([KEY]);
  });

  it("gives no reading when the settings cannot be read", async () => {
    const probe = createNotificationProbe({
      settings: async () => {
        throw new Error("undecryptable");
      },
      recipients: async () => recipients,
    });
    const harness = createSweepHarness({ items: [KEY] });
    await harness.run([probe]);
    expect(harness.raised).toEqual([]);
    expect(harness.resolved).toEqual([]);
    expect(harness.store.items.has(KEY)).toBe(true);
  });
});
