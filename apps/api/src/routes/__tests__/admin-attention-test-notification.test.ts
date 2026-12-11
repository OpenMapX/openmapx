import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installAdminRouteMocks } from "./admin-test-helpers";

const {
  session: fakeSession,
  requireAdmin: mockRequireAdmin,
  writeAuditLog,
} = installAdminRouteMocks();

const { settingValues, mailConfigured, sendMail, adminRecipients, sendWebhook, resolveAttention } =
  vi.hoisted(() => ({
    settingValues: new Map<string, unknown>(),
    mailConfigured: vi.fn(),
    sendMail: vi.fn(),
    adminRecipients: vi.fn(),
    sendWebhook: vi.fn(),
    resolveAttention: vi.fn(),
  }));

vi.mock("../../services/settings.js", () => ({
  resolveSetting: vi.fn(async (key: string) => settingValues.get(key)),
}));
vi.mock("../../utils/email.js", () => ({ mailConfigured, sendMail }));
vi.mock("../../services/admin-recipients.js", () => ({ adminRecipients }));
vi.mock("../../services/attention-webhook.js", () => ({ sendWebhook }));
vi.mock("../../services/attention.js", () => ({
  listAttention: vi.fn(async () => []),
  acknowledgeAttention: vi.fn(async () => false),
  raiseAttention: vi.fn(async () => undefined),
  resolveAttention,
}));
vi.mock("../../services/scheduler.js", () => ({ registerPeriodicTask: vi.fn() }));
vi.mock("../../utils/rate-limit.js", async (original) => ({
  ...(await original<typeof import("../../utils/rate-limit")>()),
  attentionTestNotificationLimit: { preHandler: () => async () => {} },
}));
vi.mock("../../db/index.js", () => ({ db: {} }));
// The administration plugin registers these families too; they are tested on their own.
vi.mock("../admin-overview.js", () => ({ adminOverviewRoute: async () => {} }));
vi.mock("../admin-integrations.js", () => ({ adminIntegrationsRoute: async () => {} }));
vi.mock("../admin-integration-credentials.js", () => ({
  adminIntegrationCredentialsRoute: async () => {},
}));

const HOOK = "https://chat.example/hooks/T0K3N";
let app: FastifyInstance;

beforeAll(async () => {
  const { adminRoute } = await import("../admin.js");
  app = Fastify({ logger: false });
  await app.register(adminRoute, { prefix: "/api" });
  await app.ready();
});
afterAll(() => app?.close());
beforeEach(() => {
  settingValues.clear();
  settingValues.set("operations.notifySeverity", "warning");
  settingValues.set("operations.notifyEmail", true);
  settingValues.set("operations.notifyWebhookUrl", HOOK);
  mailConfigured.mockResolvedValue(true);
  adminRecipients.mockResolvedValue([
    { userId: "admin-1", email: "first@example.test" },
    { userId: "admin-2", email: "second@example.test" },
  ]);
  sendMail.mockResolvedValue(undefined);
  sendWebhook.mockResolvedValue({ ok: true });
  resolveAttention.mockResolvedValue(true);
});
afterEach(() => {
  vi.clearAllMocks();
  mockRequireAdmin.mockReset().mockResolvedValue(fakeSession);
});

const test = () => app.inject({ method: "POST", url: "/api/admin/attention/test-notification" });

describe("POST /api/admin/attention/test-notification", () => {
  it("sends both channels when mail is configured and a URL is set", async () => {
    const response = await test();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ email: "sent", webhook: "sent" });
    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(sendMail.mock.calls.map(([mail]) => [mail.to, mail.disclosure])).toEqual([
      ["first@example.test", { userId: "admin-1", operationCode: "admin-operations-alert" }],
      ["second@example.test", { userId: "admin-2", operationCode: "admin-operations-alert" }],
    ]);
    expect(sendMail.mock.calls[0]?.[0].text).toContain("Test notification from OpenMapX");
    expect(sendWebhook).toHaveBeenCalledExactlyOnceWith(HOOK, {
      batchId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7/),
      sentAt: expect.any(String),
      items: [
        {
          id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7/),
          key: "test",
          severity: "warning",
          title: "Test notification from OpenMapX",
          raisedAt: expect.any(String),
        },
      ],
    });
  });

  it("skips both channels without mail and without a URL", async () => {
    mailConfigured.mockResolvedValue(false);
    settingValues.set("operations.notifyWebhookUrl", "");
    const response = await test();
    expect(response.json()).toEqual({ email: "skipped", webhook: "skipped" });
    expect(sendMail).not.toHaveBeenCalled();
    expect(sendWebhook).not.toHaveBeenCalled();
    expect(resolveAttention).not.toHaveBeenCalled();
  });

  it("sends the test even while notifications are off", async () => {
    settingValues.set("operations.notifySeverity", "off");
    expect((await test()).json()).toEqual({ email: "sent", webhook: "sent" });
    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(sendWebhook).toHaveBeenCalledTimes(1);
  });

  it("skips email without an administrator address", async () => {
    adminRecipients.mockResolvedValue([]);
    expect((await test()).json()).toEqual({ email: "skipped", webhook: "sent" });
    expect(sendMail).not.toHaveBeenCalled();
    expect(resolveAttention).toHaveBeenCalledExactlyOnceWith(
      "notification-delivery-failing:webhook",
      expect.anything(),
    );
  });

  it("skips email when the channel is off", async () => {
    settingValues.set("operations.notifyEmail", false);
    expect((await test()).json()).toEqual({ email: "skipped", webhook: "sent" });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("reports a failing webhook as failed while email is sent, without its URL", async () => {
    sendWebhook.mockResolvedValue({ ok: false, code: "http_500" });
    const response = await test();
    expect(response.json()).toEqual({ email: "sent", webhook: "failed" });
    expect(response.body).not.toContain("T0K3N");
    expect(response.body).not.toContain("http_500");
    expect(writeAuditLog).toHaveBeenCalledExactlyOnceWith({
      action: "attention.test_notification.send",
      actorId: fakeSession.user.id,
      details: { email: "sent", webhook: "failed" },
      request: expect.anything(),
    });
    expect(resolveAttention).toHaveBeenCalledExactlyOnceWith(
      "notification-delivery-failing:email",
      expect.anything(),
    );
  });

  it("reports a refused mail as failed and resolves only the webhook's failure item", async () => {
    sendMail.mockRejectedValueOnce(new Error("550 first@example.test refused"));
    const response = await test();
    expect(response.json()).toEqual({ email: "failed", webhook: "sent" });
    expect(response.body).not.toContain("example.test");
    expect(resolveAttention).toHaveBeenCalledExactlyOnceWith(
      "notification-delivery-failing:webhook",
      expect.anything(),
    );
  });

  it("resolves the email delivery-failure item after a sent test mail", async () => {
    settingValues.set("operations.notifyWebhookUrl", "");
    expect((await test()).json()).toEqual({ email: "sent", webhook: "skipped" });
    expect(resolveAttention).toHaveBeenCalledExactlyOnceWith(
      "notification-delivery-failing:email",
      expect.anything(),
    );
  });

  it("refuses a non-administrator", async () => {
    mockRequireAdmin.mockRejectedValueOnce(Object.assign(Error("Denied"), { statusCode: 403 }));
    expect((await test()).statusCode).toBe(403);
    expect(sendMail).not.toHaveBeenCalled();
    expect(sendWebhook).not.toHaveBeenCalled();
    expect(writeAuditLog).not.toHaveBeenCalled();
  });
});
