import type postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";

const { resolveSetting, mailConfigured } = vi.hoisted(() => ({
  resolveSetting: vi.fn(),
  mailConfigured: vi.fn(),
}));
vi.mock("../settings", () => ({ resolveSetting }));
vi.mock("../../utils/email", () => ({ mailConfigured }));

import {
  channelsFor,
  enqueueNotifications,
  NOTIFICATION_DELAY_MS,
  NOTIFICATION_RATE_WINDOW_MS,
  notificationOccurrence,
  notificationTitle,
  readNotificationSettings,
} from "../attention-notifications";

afterEach(() => vi.resetAllMocks());

describe("attention notifications", () => {
  it("chooses both channels without settings, except a failing channel's own alert", () => {
    expect(channelsFor("storage-low:data")).toEqual(["email", "webhook"]);
    expect(channelsFor("notification-delivery-failing:email")).toEqual(["webhook"]);
    expect(channelsFor("notification-delivery-failing:webhook")).toEqual(["email"]);
    expect(channelsFor("notification-delivery-failing:unknown")).toEqual(["email", "webhook"]);
    expect(resolveSetting).not.toHaveBeenCalled();
  });

  it("identifies occurrences by the stored raise time and severity", () => {
    expect(
      notificationOccurrence({ raisedAt: "2026-11-25T10:00:00.123Z", severity: "warning" }),
    ).toBe("2026-11-25T10:00:00.123Z|warning");
    expect(NOTIFICATION_DELAY_MS).toBe(300_000);
    expect(NOTIFICATION_RATE_WINDOW_MS).toBe(86_400_000);
  });

  it("binds notification values and uses a five minute delay", async () => {
    const unsafe = vi.fn().mockResolvedValue([]);
    const sql = { unsafe } as unknown as Pick<postgres.Sql, "unsafe">;
    const now = new Date("2026-11-25T10:00:00Z");
    await enqueueNotifications(
      sql,
      { key: "storage-low:data", severity: "warning", raisedAt: now.toISOString() },
      ["email", "webhook"],
      now,
    );
    expect(unsafe).toHaveBeenCalledTimes(2);
    for (const [statement, values] of unsafe.mock.calls) {
      expect(statement).toMatch(/ON CONFLICT \(attention_key, occurrence, channel\) DO UPDATE/i);
      expect(statement).toMatch(/WHERE attention_notification.status = 'canceled'/);
      expect(statement).toContain("created_at = EXCLUDED.created_at");
      expect(statement).not.toContain("storage-low:data");
      expect(values).toEqual(
        expect.arrayContaining([
          "storage-low:data",
          `${now.toISOString()}|warning`,
          "warning",
          "2026-11-25T10:05:00.000Z",
          now.toISOString(),
        ]),
      );
    }
    expect(resolveSetting).not.toHaveBeenCalled();
  });

  it("removes links and scrubs credentials and personal data from every title", () => {
    expect(
      notificationTitle(
        "Disk token=abc password=topsecret for erika@localhost at 192.0.2.1:443",
        {},
      ),
    ).toBe("Disk token=[redacted] password=[redacted] for <email> at <ip>:443");
    expect(notificationTitle("See https://evil.example/x and www.evil.example", {})).not.toContain(
      "evil.example",
    );
    expect(
      notificationTitle("Read /Users/erika/openmapx/state at maps.example.org", {
        instanceDir: "/Users/erika/openmapx",
        domain: "maps.example.org",
      }),
    ).not.toContain("erika");
  });

  it("reads delivery settings only when requested, normalizing an empty webhook", async () => {
    resolveSetting.mockImplementation(
      async (key: string) =>
        ({
          "operations.notifySeverity": "critical",
          "operations.notifyEmail": false,
          "operations.notifyWebhookUrl": "",
        })[key],
    );
    mailConfigured.mockResolvedValue(true);
    expect(await readNotificationSettings()).toEqual({
      severity: "critical",
      email: false,
      webhookUrl: null,
      mailConfigured: true,
    });
    resolveSetting
      .mockResolvedValueOnce("off")
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce("https://ntfy.example/topic");
    expect(await readNotificationSettings()).toMatchObject({
      severity: "off",
      email: true,
      webhookUrl: "https://ntfy.example/topic",
    });
  });

  it("propagates an unreadable webhook setting so delivery can leave due rows untouched", async () => {
    resolveSetting.mockRejectedValue(new Error("unreadable setting"));
    mailConfigured.mockResolvedValue(false);
    await expect(readNotificationSettings()).rejects.toThrow("unreadable setting");
  });
});
