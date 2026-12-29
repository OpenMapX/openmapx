import {
  getOsmQueryEngineState,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SETTING_DEFS,
  SecretSettingUnreadableError,
  settingEnvName,
} from "../../services/settings";
import { createAdminTestApp, installAdminRouteMocks } from "./admin-test-helpers.js";

const {
  session: fakeSession,
  requireAdmin: mockRequireAdmin,
  writeAuditLog: mockWriteAuditLog,
} = installAdminRouteMocks();

vi.mock("../../integration-host.js", () => ({
  getAllIntegrations: () => [
    {
      id: "grey",
      manifest: { dataSources: [{ sourceId: "grey-source", commercialUse: "unknown" }] },
    },
    { id: "nc", manifest: { dataSources: [{ sourceId: "nc-source", commercialUse: "no" }] } },
  ],
}));

// App logger (used by GET /admin/logs)
const mockGetEntries = vi.fn().mockReturnValue({ entries: [], total: 0 });
const mockGetSources = vi.fn().mockReturnValue([]);
const mockListStoredAppLogs = vi.fn().mockResolvedValue({ entries: [], total: 0, sources: [] });
vi.mock("../../services/app-logger.js", () => ({
  listStoredAppLogs: (...args: unknown[]) => mockListStoredAppLogs(...args),
  appLogger: {
    add: vi.fn(),
    getEntries: (...args: unknown[]) => mockGetEntries(...args),
    getSources: (...args: unknown[]) => mockGetSources(...args),
    // The process logger, reached through the integration host, mirrors into this stream.
    createPinoStream: () => ({ write: () => true }),
  },
}));

// Email utilities
const mockLoadEmailConfig = vi.fn();
const mockSendViaEmailLabs = vi.fn().mockResolvedValue(undefined);
const mockSendViaLettermint = vi.fn().mockResolvedValue(undefined);
const mockSendViaSmtp = vi.fn().mockResolvedValue(undefined);
const mockMailConfigured = vi.fn().mockResolvedValue(true);
vi.mock("../../utils/email.js", async (importOriginal) => ({
  mailConfigured: (...args: unknown[]) => mockMailConfigured(...args),
  loadEmailConfig: (...args: unknown[]) => mockLoadEmailConfig(...args),
  mailFailureReason: (error: Error) => error.message,
  sendViaEmailLabs: (...args: unknown[]) => mockSendViaEmailLabs(...args),
  sendViaLettermint: (...args: unknown[]) => mockSendViaLettermint(...args),
  sendViaSmtp: (...args: unknown[]) => mockSendViaSmtp(...args),
  smtpFailure: (await importOriginal<typeof import("../../utils/email")>()).smtpFailure,
}));

// Rate limiters: no-op
vi.mock("../../utils/rate-limit.js", () => ({
  emailTestLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
  serviceActionLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
  publicApiLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
  authLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
  expensivePublicApiLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
  tilePublicApiLimit: { preHandler: () => vi.fn().mockResolvedValue(undefined) },
}));

// DB: systemSetting table; chain must satisfy .select().from() and
// .insert().values().onConflictDoUpdate() call shapes
const mockDbSelect = vi.fn();
const mockDbInsert = vi.fn();

let selectResolveWith: unknown[] = [];

function makeSelectChain() {
  const chain: Record<string, unknown> = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    for: vi.fn().mockReturnThis(),
    // biome-ignore lint/suspicious/noThenProperty: drizzle builders are thenable; stub must mirror that.
    then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
      return Promise.resolve(selectResolveWith).then(onFulfilled, onRejected);
    },
  };
  return chain;
}

const insertChain = {
  values: vi.fn().mockReturnThis(),
  onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
};
const deleteChain = { where: vi.fn().mockResolvedValue(undefined) };
const mockDbDelete = vi.fn();
mockDbSelect.mockImplementation(() => makeSelectChain());
mockDbInsert.mockReturnValue(insertChain);
mockDbDelete.mockReturnValue(deleteChain);

vi.mock("../../db/index.js", () => ({
  db: {
    select: (...args: unknown[]) => mockDbSelect(...args),
    insert: (...args: unknown[]) => mockDbInsert(...args),
    transaction: async (run: (tx: unknown) => Promise<unknown>) =>
      run({
        select: (...args: unknown[]) => mockDbSelect(...args),
        insert: (...args: unknown[]) => mockDbInsert(...args),
        delete: (...args: unknown[]) => mockDbDelete(...args),
      }),
  },
}));
vi.mock("../../db/schema.js", () => ({
  systemSetting: {
    key: "key",
    value: "value",
    updatedAt: "updatedAt",
    updatedByUserId: "updatedByUserId",
  },
  systemSecret: { key: "key", updatedAt: "updatedAt", updatedByUserId: "updatedByUserId" },
}));

let app: FastifyInstance;

beforeAll(async () => {
  const { adminSettingsRoute } = await import("../admin-settings.js");
  app = await createAdminTestApp(adminSettingsRoute);
});

afterAll(() => app?.close());
beforeEach(() => {
  for (const definition of SETTING_DEFS) vi.stubEnv(settingEnvName(definition.key), undefined);
});
afterEach(() => {
  selectResolveWith = [];
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("GET /admin/settings", () => {
  it("returns groups with resolved settings (all defaults, no DB rows)", async () => {
    // selectChain returns [] by default: all settings resolve to their defaults
    const res = await app.inject({ method: "GET", url: "/admin/settings" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body.groups)).toBe(true);
    expect(body.groups.map((g: { id: string }) => g.id)).toEqual([
      "auth",
      "email",
      "map",
      "policy",
      "legal",
      "operations",
      "extensions",
      "updates",
      "backups",
    ]);
    const email = body.groups.find((g: { id: string }) => g.id === "email");
    expect(email.settings.find((s: { key: string }) => s.key === "smtp.security")).toMatchObject({
      value: "starttls",
      source: "default",
      envVar: "SMTP_SECURITY",
      options: ["starttls", "tls", "none"],
    });
    const operations = body.groups.find((g: { id: string }) => g.id === "operations");
    expect(operations.label).toBe("Operations");
    expect(operations.settings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "operations.notifySeverity",
          value: "warning",
          options: ["warning", "critical", "off"],
          envVar: "OPERATIONS_NOTIFY_SEVERITY",
        }),
        expect.objectContaining({ key: "operations.notifyEmail", value: true }),
        expect.objectContaining({ key: "operations.notifyWebhookUrl", secret: true }),
        // Only the host sets it; Admin shows it read-only.
        expect.objectContaining({
          key: "operations.watchdog",
          value: true,
          envOverride: true,
          envVar: "OPERATIONS_WATCHDOG",
        }),
      ]),
    );
    expect(operations).not.toHaveProperty("notices");
  });

  it("notes on the operations group that mail is not configured", async () => {
    mockMailConfigured.mockResolvedValueOnce(false);
    const body = (await app.inject({ method: "GET", url: "/admin/settings" })).json();
    const notices = Object.fromEntries(
      body.groups.map((group: { id: string; notices?: string[] }) => [group.id, group.notices]),
    );
    expect(notices.operations).toEqual(["mail-not-configured"]);
    expect(Object.values(notices).filter(Boolean)).toHaveLength(1);
  });

  it("shows the settings without the notice when mail cannot be checked", async () => {
    mockMailConfigured.mockRejectedValueOnce(new Error("database unavailable"));
    const res = await app.inject({ method: "GET", url: "/admin/settings" });
    expect(res.statusCode).toBe(200);
    expect(
      res.json().groups.find((group: { id: string }) => group.id === "operations"),
    ).not.toHaveProperty("notices");
  });

  it("reflects database overrides when rows are returned", async () => {
    selectResolveWith = [{ key: "smtp.host", value: "mail.example.test" }];

    const res = await app.inject({ method: "GET", url: "/admin/settings" });

    expect(res.statusCode).toBe(200);
    const email = res.json().groups.find((g: { id: string }) => g.id === "email");
    const host = email.settings.find((s: { key: string }) => s.key === "smtp.host");
    expect(host).toMatchObject({ value: "mail.example.test", source: "database" });
  });

  it("redacts env-sourced secrets but exposes non-secret env values", async () => {
    vi.stubEnv("MAPTILER_API_KEY", "super-secret-key");
    vi.stubEnv("SMTP_HOST", "mail.env.test");
    vi.stubEnv("OPERATIONS_NOTIFY_WEBHOOK_URL", "https://ntfy.example/private-topic");

    const res = await app.inject({ method: "GET", url: "/admin/settings" });
    const body = res.json();

    // An env-sourced secret is flagged as set + locked, but its raw value
    // must never reach the browser.
    const map = body.groups.find((g: { id: string }) => g.id === "map");
    const apiKey = map.settings.find((s: { key: string }) => s.key === "maptiler.apiKey");
    expect(apiKey).toMatchObject({ source: "env", envOverride: true, secret: true });
    expect(apiKey.value).not.toBe("super-secret-key");
    expect(res.body).not.toContain("private-topic");
    expect(
      body.groups
        .find((g: { id: string }) => g.id === "operations")
        .settings.find((s: { key: string }) => s.key === "operations.notifyWebhookUrl"),
    ).toMatchObject({ secret: true, envOverride: true, value: "***" });

    // A non-secret env override exposes its real value so the UI can show it.
    const email = body.groups.find((g: { id: string }) => g.id === "email");
    const host = email.settings.find((s: { key: string }) => s.key === "smtp.host");
    expect(host).toMatchObject({ value: "mail.env.test", source: "env", envOverride: true });
  });

  it("refuses to show settings while an environment value is invalid", async () => {
    vi.stubEnv("SMTP_PORT", "five");
    const res = await app.inject({ method: "GET", url: "/admin/settings" });
    expect(res.statusCode).toBe(500);
  });

  it("shows the host schedule and copy limits, including explicit off switches", async () => {
    vi.stubEnv("BACKUPS_SCHEDULE_ENABLED", "false");
    vi.stubEnv("BACKUPS_SCHEDULE_TIME", "23:59");
    vi.stubEnv("BACKUPS_KEEP_LOCAL", "1");
    vi.stubEnv("BACKUPS_KEEP_OFF_HOST", "1000");
    vi.stubEnv("BACKUPS_VERIFY_WEEKLY", "false");
    const res = await app.inject({ method: "GET", url: "/admin/settings" });
    expect(res.statusCode).toBe(200);
    const backups = res.json().groups.find((group: { id: string }) => group.id === "backups");
    expect(backups.settings).toMatchObject([
      { value: false, envOverride: true, envVar: "BACKUPS_SCHEDULE_ENABLED" },
      { value: "23:59", envOverride: true, envVar: "BACKUPS_SCHEDULE_TIME" },
      { value: 1, envOverride: true, envVar: "BACKUPS_KEEP_LOCAL" },
      { value: 1000, envOverride: true, envVar: "BACKUPS_KEEP_OFF_HOST" },
      { value: false, envOverride: true, envVar: "BACKUPS_VERIFY_WEEKLY" },
    ]);
  });

  it("shows the backup period only the environment sets as locked", async () => {
    vi.stubEnv("RETENTION_BACKUP_DAYS", "14");
    const res = await app.inject({ method: "GET", url: "/admin/settings" });
    const legal = res.json().groups.find((g: { id: string }) => g.id === "legal");
    expect(
      legal.settings.find((s: { key: string }) => s.key === "retention.backupDays"),
    ).toMatchObject({
      value: 14,
      source: "env",
      envOverride: true,
      envVar: "RETENTION_BACKUP_DAYS",
    });
    vi.stubEnv("RETENTION_BACKUP_DAYS", undefined);
    const fallback = await app.inject({ method: "GET", url: "/admin/settings" });
    expect(
      fallback
        .json()
        .groups.find((g: { id: string }) => g.id === "legal")
        .settings.find((s: { key: string }) => s.key === "retention.backupDays"),
    ).toMatchObject({ value: 30, source: "default", envOverride: true });
  });

  it("always shows the MapTiler key in the map group", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/settings" });
    const body = res.json();

    const map = body.groups.find((g: { id: string }) => g.id === "map");
    const apiKey = map.settings.find((s: { key: string }) => s.key === "maptiler.apiKey");
    expect(apiKey).toBeDefined();
    expect(apiKey.showWhen).toBeUndefined();
  });

  it("exposes editable operator, contact, governance and retention facts in stable subgroups", async () => {
    selectResolveWith = [
      { key: "legal.controller.name", value: "Persisted Controller" },
      { key: "legal.controller.email", value: "legal@example.test" },
    ];

    const res = await app.inject({ method: "GET", url: "/admin/settings" });
    const legal = res.json().groups.find((group: { id: string }) => group.id === "legal");
    const byKey = Object.fromEntries(
      legal.settings.map((setting: { key: string }) => [setting.key, setting]),
    );

    expect(byKey["legal.controller.name"]).toMatchObject({
      subgroup: "operator",
      value: "Persisted Controller",
      source: "database",
      envVar: "LEGAL_CONTROLLER_NAME",
    });
    expect(byKey["legal.controller.street"].subgroup).toBe("operator");
    expect(byKey["legal.controller.postalCode"].subgroup).toBe("operator");
    expect(byKey["legal.controller.city"].subgroup).toBe("operator");
    expect(byKey["legal.controller.country"].subgroup).toBe("operator");
    expect(byKey["legal.controller.email"]).toMatchObject({
      subgroup: "contact",
      value: "legal@example.test",
    });
    expect(byKey["legal.controller.phone"].subgroup).toBe("contact");
    expect(byKey["legal.dataRequestEmail"].subgroup).toBe("contact");
    expect(byKey["legal.supervisoryAuthority.name"].subgroup).toBe("governance");
    expect(byKey["legal.deploymentJurisdiction"].subgroup).toBe("governance");
    for (const key of [
      "retention.serverLogDays",
      "retention.privacyCaseDays",
      "retention.auditLogDays",
      "retention.adminJobDays",
      "retention.backupDays",
    ])
      expect(byKey[key].subgroup).toBe("retention");
  });

  it("keeps the request-contact field editable when only the controller email is env-managed", async () => {
    vi.stubEnv("LEGAL_CONTROLLER_EMAIL", "legal@example.test");
    vi.stubEnv("LEGAL_DATA_REQUEST_EMAIL", "");

    const res = await app.inject({ method: "GET", url: "/admin/settings" });
    const legal = res.json().groups.find((group: { id: string }) => group.id === "legal");
    const requestEmail = legal.settings.find(
      (setting: { key: string }) => setting.key === "legal.dataRequestEmail",
    );

    expect(requestEmail).toMatchObject({ value: "", source: "default", envOverride: false });
  });

  it("rejects unauthenticated requests with 401", async () => {
    mockRequireAdmin.mockRejectedValueOnce(
      Object.assign(new Error("Authentication required"), { statusCode: 401 }),
    );

    const res = await app.inject({ method: "GET", url: "/admin/settings" });

    expect(res.statusCode).toBe(401);
  });
});

describe("PATCH /admin/settings", () => {
  it("rejects the previous satellite approval after rotating the effective key", async () => {
    const preview = async (key: string) => {
      vi.stubEnv("MAPTILER_API_KEY", key);
      const response = await app.inject({ method: "GET", url: "/admin/settings" });
      expect(response.body).not.toContain(key);
      const settings = response
        .json()
        .groups.flatMap((g: { settings: { key: string }[] }) => g.settings);
      const grants = settings.find((s: { key: string }) => s.key === "dataUse.approvedSources");
      return grants.providerChoices.find((c: { id: string }) => c.id === "maptiler-satellite").code;
    };
    const save = (code: string) =>
      app.inject({
        method: "PATCH",
        url: "/admin/settings",
        payload: { "dataUse.approvedSources": code },
      });
    const first = await preview("first-satellite-key");
    const next = await preview("next-satellite-key");
    expect(next).not.toBe(first);
    expect((await save(first)).statusCode).toBe(400);
    expect((await save(next)).statusCode).toBe(200);
  });

  it("rejects bare or obsolete approvals and accepts only a currently reviewed code", async () => {
    const response = await app.inject({ method: "GET", url: "/admin/settings" });
    const settings = response
      .json()
      .groups.flatMap((group: { settings: { key: string }[] }) => group.settings);
    const setting = settings.find((s: { key: string }) => s.key === "dataUse.approvedSources");
    const code = setting.providerChoices.find(
      (entry: { id: string }) => entry.id === "grey-source",
    ).code;
    const save = (value: string) =>
      app.inject({
        method: "PATCH",
        url: "/admin/settings",
        payload: { "dataUse.approvedSources": value },
      });
    expect((await save("grey-source")).statusCode).toBe(400);
    expect((await save(code + "old")).statusCode).toBe(400);
    expect((await save(code)).statusCode).toBe(200);
  });
  it("requires a fresh list of recipients when lifting Local queries", async () => {
    selectResolveWith = [{ key: "dataUse.localQueriesOnly", value: true }];
    const preview = await app.inject({ method: "GET", url: "/admin/settings" });
    const settings = preview
      .json()
      .groups.flatMap((group: { settings: { key: string }[] }) => group.settings);
    expect(
      settings.find((s: { key: string }) => s.key === "dataUse.approvedSources").options,
    ).toContain("grey-source");
    const resume = (extra: Record<string, unknown>) =>
      app.inject({
        method: "PATCH",
        url: "/admin/settings",
        payload: { "dataUse.localQueriesOnly": false, ...extra },
      });
    expect((await resume({})).statusCode).toBe(400);
    expect((await resume({ confirmHostedRecipients: ["old"] })).statusCode).toBe(400);
    expect((await resume({ confirmHostedRecipients: [] })).statusCode).toBe(200);
  });
  it("keeps all five backup controls on the host even when no override is set", async () => {
    const response = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: {
        "backups.scheduleEnabled": false,
        "backups.scheduleTime": "17:32",
        "backups.keepLocal": 1,
        "backups.keepOffHost": 1,
        "backups.verifyWeekly": false,
      },
    });
    // As with other environment-only settings, a PATCH returns the effective values.
    expect(response.statusCode).toBe(200);
    expect(mockDbInsert).not.toHaveBeenCalled();
    const backupGroup = response
      .json()
      .groups.find((group: { id: string }) => group.id === "backups");
    expect(backupGroup.settings).toMatchObject([
      { key: "backups.scheduleEnabled", value: true, envOverride: true },
      { key: "backups.scheduleTime", value: "", envOverride: true },
      { key: "backups.keepLocal", value: 3, envOverride: true },
      { key: "backups.keepOffHost", value: 14, envOverride: true },
      { key: "backups.verifyWeekly", value: true, envOverride: true },
    ]);
  });

  it("enforces new and previous restrictions when the post-commit read fails but the settings view succeeds", async () => {
    const policy = await import("../../services/data-use-policy.js");
    vi.stubEnv(
      "DATA_USE_APPROVED_SOURCES",
      policy
        .providerSettingsPreview({})
        .choices.map((c) => c.code)
        .join(","),
    );
    selectResolveWith = [
      { key: "dataUse.allowNonCommercial", value: false },
      { key: "dataUse.allowGreyArea", value: true },
    ];
    await policy.refreshDataUsePolicy();
    expect([...policy.getGatedSourceIdsSync()]).toEqual(["nc-source"]);
    mockDbSelect.mockImplementationOnce(() => {
      throw Error("temporary failure");
    });
    selectResolveWith = [
      { key: "dataUse.allowGreyArea", value: false },
      { key: "dataUse.allowNonCommercial", value: true },
    ];
    const res = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: { "dataUse.allowGreyArea": false, "dataUse.allowNonCommercial": true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      ok: true,
      groups: expect.arrayContaining([
        expect.objectContaining({
          id: "policy",
          settings: expect.arrayContaining([
            expect.objectContaining({ key: "dataUse.allowGreyArea", value: false }),
          ]),
        }),
      ]),
    });
    expect([...policy.getGatedSourceIdsSync()].sort()).toEqual(["grey-source", "nc-source"]);
    expect((await policy.getRoadConditionsPolicySnapshot()).authoritative).toBe(false);
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(1500);
      expect((await policy.getRoadConditionsPolicySnapshot()).authoritative).toBe(true);
      expect([...policy.getGatedSourceIdsSync()]).toEqual(["grey-source"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes allowed keys to DB, returns updated groups", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: { "smtp.host": "mail.example.test" },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(Array.isArray(body.groups)).toBe(true);
    expect(mockDbInsert).toHaveBeenCalled();
    expect(mockWriteAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: "setting.update", actorId: fakeSession.user.id }),
    );
  });

  it("returns 400 when body is not an object", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: null as unknown as object,
    });

    expect(res.statusCode).toBe(400);
  });

  it("rejects a value that does not match the declared number type", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: { "auth.sessionDurationHours": "abc" },
    });

    expect(res.statusCode).toBe(400);
    expect(mockDbInsert).not.toHaveBeenCalled();
  });

  it.each([
    ["legal.controller.name", "   "],
    ["legal.controller.street", "Street 1\nUnexpected line"],
    ["legal.controller.email", "not-an-email"],
    ["legal.dataRequestEmail", "privacy at example.test"],
    ["legal.supervisoryAuthority.url", "javascript:alert(1)"],
    ["retention.privacyCaseDays", 14],
    ["smtp.security", "true"],
  ])("rejects unsafe legal setting %s", async (key, value) => {
    const res = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: { [key]: value },
    });

    expect(res.statusCode).toBe(400);
    expect(mockDbInsert).not.toHaveBeenCalled();
  });

  it("writes a value that matches the declared number type", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: { "auth.sessionDurationHours": 24 },
    });

    expect(res.statusCode).toBe(200);
    expect(mockDbInsert).toHaveBeenCalled();
  });

  it("rejects a value that does not match the declared boolean type", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: { "dataUse.allowNonCommercial": "yes" },
    });

    expect(res.statusCode).toBe(400);
  });

  it("silently skips keys that are env-overridden", async () => {
    // An SMTP_HOST env override prevents the write; the backup period is never stored.
    vi.stubEnv("SMTP_HOST", "mail.env.test");

    const res = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: { "smtp.host": "Should Not Write", "retention.backupDays": 14 },
    });

    expect(res.statusCode).toBe(200);
    // The insert mock should not have been called for the env-overridden key
    // (the route silently skips it: no 400)
    expect(res.json().ok).toBe(true);

    expect(mockDbInsert).not.toHaveBeenCalled();
  });
});

describe("POST /admin/settings/test-email", () => {
  const smtp = { provider: "smtp", from: "maps@example.test", smtp: { host: "mail.example.test" } };

  it("sends through the configured provider and reports the recipient", async () => {
    mockLoadEmailConfig.mockResolvedValueOnce(smtp);
    const res = await app.inject({ method: "POST", url: "/admin/settings/test-email" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      message: `Test email sent to ${fakeSession.user.email} via smtp`,
    });
    expect(mockSendViaSmtp).toHaveBeenCalledOnce();
  });

  it.each([undefined, "   "])("rejects a missing SMTP host (%s) before sending", async (host) => {
    vi.stubEnv("SMTP_HOST", host);
    const email = await vi.importActual<typeof import("../../utils/email")>("../../utils/email.js");
    mockLoadEmailConfig.mockImplementationOnce(email.loadEmailConfig);
    const res = await app.inject({ method: "POST", url: "/admin/settings/test-email" });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "SMTP host is not configured" });
    expect(mockSendViaSmtp).not.toHaveBeenCalled();
  });

  it("says which stored credential the secrets key cannot open, with 400", async () => {
    const error = new SecretSettingUnreadableError(
      "smtp.password",
      new Error("A stored secret cannot be decrypted with the configured secrets key"),
    );
    mockLoadEmailConfig.mockRejectedValueOnce(error);
    const res = await app.inject({ method: "POST", url: "/admin/settings/test-email" });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: error.message });
    expect(res.json().error).toMatch(/smtp\.password cannot be read: A stored secret cannot be/);
    expect(mockSendViaSmtp).not.toHaveBeenCalled();
  });

  it.each([
    ["connection refused", {}, "connection refused"],
    [
      "Invalid login: 535 5.7.8 Refused",
      { code: "EAUTH", command: "AUTH PLAIN", responseCode: 535 },
      "The mail provider refused the message",
    ],
  ])(
    "replies with the failure detail %s and keeps a refusal's text out of the audit record",
    async (details, fields, recorded) => {
      mockLoadEmailConfig.mockResolvedValueOnce(smtp);
      mockSendViaSmtp.mockRejectedValueOnce(Object.assign(new Error(details), fields));
      const res = await app.inject({ method: "POST", url: "/admin/settings/test-email" });

      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "Failed to send test email", details });
      expect(mockWriteAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expect.objectContaining({ status: "failed", error: recorded }),
        }),
      );
    },
  );

  it("keeps the text of a failure after sending out of the reply", async () => {
    mockLoadEmailConfig.mockResolvedValueOnce(smtp);
    mockWriteAuditLog.mockRejectedValueOnce(new Error("synthetic database detail"));
    const res = await app.inject({ method: "POST", url: "/admin/settings/test-email" });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "Service administration failed" });
    expect(mockWriteAuditLog).toHaveBeenCalledOnce();
  });
});

describe("GET /admin/logs", () => {
  it("returns entries and sources from appLogger", async () => {
    mockGetEntries.mockReturnValueOnce({
      entries: [
        {
          id: 1,
          level: "info",
          source: "api",
          message: "started",
          time: 1,
          metadata: { port: 3001 },
        },
      ],
      total: 1,
    });
    mockGetSources.mockReturnValueOnce(["api", "admin"]);

    const res = await app.inject({ method: "GET", url: "/admin/logs" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.entries).toEqual([
      {
        id: 1,
        level: "info",
        source: "api",
        message: "started",
        time: 1,
        metadata: { port: 3001 },
      },
    ]);
    expect(body.sources).toEqual(["api", "admin"]);
    expect(body.total).toBe(1);
    expect(mockListStoredAppLogs).not.toHaveBeenCalled();
  });

  it("reads the stored warnings and errors with the same filters and paging", async () => {
    mockListStoredAppLogs.mockResolvedValueOnce({
      entries: [{ id: 42, level: "error", source: "jobs", message: "job failed", time: 7 }],
      total: 1,
      sources: ["jobs", "mail"],
    });

    const res = await app.inject({
      method: "GET",
      url: "/admin/logs?store=stored&level=error&source=jobs&search=failed&since=5&limit=900&offset=10",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      entries: [{ id: 42, level: "error", source: "jobs", message: "job failed", time: 7 }],
      total: 1,
      sources: ["jobs", "mail"],
    });
    expect(mockListStoredAppLogs).toHaveBeenCalledWith({
      level: "error",
      source: "jobs",
      search: "failed",
      since: 5,
      limit: 500,
      offset: 10,
    });
    expect(mockGetEntries).not.toHaveBeenCalled();
  });

  it.each(["memory", "stored"])("checks the Date limit before reading %s logs", async (store) => {
    const url = `/admin/logs?store=${store}&since=`;
    const invalid = await app.inject(`${url}8640000000000001`);
    expect(invalid.statusCode).toBe(400);
    expect(mockGetEntries).not.toHaveBeenCalled();
    expect(mockListStoredAppLogs).not.toHaveBeenCalled();

    const valid = await app.inject(`${url}8640000000000000`);
    expect(valid.statusCode).toBe(200);
    expect(store === "stored" ? mockListStoredAppLogs : mockGetEntries).toHaveBeenCalledWith(
      expect.objectContaining({ since: 8640000000000000 }),
    );
  });

  it("refuses an unknown store", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/logs?store=disk" });
    expect(res.statusCode).toBe(400);
    expect(mockListStoredAppLogs).not.toHaveBeenCalled();
  });
});

describe("admin settings authentication", () => {
  it.each([
    ["PATCH", "/admin/settings", null],
    ["PATCH", "/admin/settings", { "basemap.provider": "unknown" }],
    ["GET", "/admin/logs?limit=all", undefined],
  ] as const)(
    "answers %s %s with 401 before validating its input",
    async (method, url, payload) => {
      const valid = await app.inject({ method, url, payload: payload as never });
      expect(valid.statusCode).toBe(400);

      mockRequireAdmin.mockRejectedValueOnce(
        Object.assign(new Error("Authentication required"), { statusCode: 401 }),
      );
      const res = await app.inject({ method, url, payload: payload as never });
      expect(res.statusCode).toBe(401);
    },
  );
});

describe("hosted basemap admin selection", () => {
  it("accepts a valid hosted preference and rejects unknown choices", async () => {
    const valid = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: { "basemap.provider": "openfreemap" },
    });
    expect(valid.statusCode).toBe(200);
    const invalid = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: { "basemap.provider": "unknown" },
    });
    expect(invalid.statusCode).toBe(400);
  });
});

describe("map settings review regressions", () => {
  it("preserves a redacted secret when saving a hosted provider", async () => {
    selectResolveWith = [{ key: "maptiler.apiKey", value: "existing-key" }];
    const res = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: { "basemap.provider": "openfreemap", "maptiler.apiKey": "***" },
    });
    expect(res.statusCode).toBe(200);
    expect(insertChain.values).toHaveBeenCalledTimes(1);
    expect(insertChain.values).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "basemap.provider",
        value: "openfreemap",
      }),
    );
  });
  it("stores an explicit secret replacement encrypted", async () => {
    vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 0x5a).toString("base64url"));
    const res = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: { "maptiler.apiKey": "replacement-key" },
    });
    expect(res.statusCode).toBe(200);
    expect(insertChain.values).toHaveBeenCalledTimes(1);
    const [row] = insertChain.values.mock.calls[0] ?? [];
    expect(row).toMatchObject({
      key: "maptiler.apiKey",
      ciphertext: expect.any(String),
      iv: expect.any(String),
      tag: expect.any(String),
    });
    expect(row).not.toHaveProperty("value");
    expect(JSON.stringify(row)).not.toContain("replacement-key");
  });
  it("removes a secret cleared to empty, even without a key", async () => {
    vi.stubEnv("OPENMAPX_SECRETS_KEY", undefined);
    const res = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: { "maptiler.apiKey": "" },
    });
    expect(res.statusCode).toBe(200);
    expect(mockDbDelete).toHaveBeenCalledTimes(1);
    expect(insertChain.values).not.toHaveBeenCalled();
  });
  it("refuses to save a secret without a usable key and says how to get one", async () => {
    vi.stubEnv("OPENMAPX_SECRETS_KEY", Buffer.alloc(32, 0x5a).toString("hex"));
    const res = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: { "maptiler.apiKey": "replacement-key", "basemap.provider": "openfreemap" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/64-character hex format is not accepted/);
    expect(mockDbInsert).not.toHaveBeenCalled();
  });
  it("locks the provider while the environment sets it, and saves it otherwise", async () => {
    vi.stubEnv("BASEMAP_PROVIDER", "maptiler");
    const get = await app.inject("/admin/settings");
    expect(get.statusCode).toBe(200);
    const setting = get
      .json()
      .groups.find((g: { id: string }) => g.id === "map")
      .settings.find((s: { key: string }) => s.key === "basemap.provider");
    expect(setting).toMatchObject({ envOverride: true, value: "maptiler" });
    vi.stubEnv("BASEMAP_PROVIDER", "");
    const res = await app.inject({
      method: "PATCH",
      url: "/admin/settings",
      payload: { "basemap.provider": "openfreemap" },
    });
    expect(res.statusCode).toBe(200);
    expect(insertChain.values).toHaveBeenCalledWith(
      expect.objectContaining({ key: "basemap.provider", value: "openfreemap" }),
    );
  });
});

describe("OSM query settings", () => {
  const key = "osmQuery.allowPublicOverpass";
  const primary = "osmQuery.primaryEngine";
  afterEach(() => setOsmQueryEngineState(null));

  async function permission() {
    const response = await app.inject("/admin/settings");
    expect(response.statusCode).toBe(200);
    const map = response.json().groups.find((group: { id: string }) => group.id === "map");
    return map.settings.find((setting: { key: string }) => setting.key === key);
  }

  async function save(payload: Record<string, string | boolean>) {
    const response = await app.inject({ method: "PATCH", url: "/admin/settings", payload });
    expect(response.statusCode).toBe(200);
    for (const [key, value] of Object.entries(payload))
      expect(insertChain.values).toHaveBeenCalledWith(expect.objectContaining({ key, value }));
  }

  it.each([
    ["", false],
    ["0", false],
  ] as const)("resolves public access with env %s", async (env, value) => {
    vi.stubEnv("OSM_QUERY_ALLOW_PUBLIC_OVERPASS", env);
    expect(await permission()).toMatchObject({ value, envOverride: !!env });
  });

  it("keeps the baked seed on a save before registry initialization", async () => {
    await import("../../services/service-registry");
    vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "overpass:80");
    selectResolveWith = [{ key, value: true }];
    await save({ [key]: true });
    expect(getOsmQueryEngineState()).toMatchObject({
      selectionVerified: false,
      engines: [{ serviceId: "overpass" }],
      allowPublicOverpass: false,
    });
  });

  it("reorders live engines when the primary changes", async () => {
    const { initServiceRegistry } = await import("../../services/service-registry");
    vi.stubEnv("OPENMAPX_APPLIED_SERVICES", undefined);
    vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "overpass,regol-server");
    await initServiceRegistry();
    expect(getOsmQueryEngineState().engines[0]?.serviceId).toBe("regol-server");
    selectResolveWith = [{ key: primary, value: "overpass" }];
    await save({ [primary]: "overpass" });
    expect(getOsmQueryEngineState().engines.map((e) => e.serviceId)).toEqual([
      "overpass",
      "regol-server",
    ]);
  });

  it("preserves the save and keeps legacy public dispatch suspended across applies and reloads", async () => {
    const { loadOsmQuerySettings } = await import("../../services/osm-query-engine-state");
    const registry = await import("../../services/service-registry");
    vi.stubEnv("OPENMAPX_APPLIED_SERVICES", undefined);
    vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "overpass");
    selectResolveWith = [{ key, value: true }];
    await loadOsmQuerySettings();
    await registry.initServiceRegistry();
    expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
    selectResolveWith = [{ key: primary, value: "invalid" }];
    await save({ [primary]: "overpass", [key]: false });
    expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
    registry.getServiceRegistry().applyEnabledIds(new Set(["overpass"]));
    expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);

    selectResolveWith = [{ key, value: true }];
    expect(await permission()).toMatchObject({
      value: true,
      dispatchSuspended: true,
      dispatchReadFailed: true,
    });
    await loadOsmQuerySettings();
    expect(await permission()).not.toHaveProperty("dispatchReadFailed");
    expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
  });

  it("applies source exclusions before reloading OSM settings from the same save", async () => {
    const policy = await import("../../services/data-use-policy.js");
    vi.stubEnv(
      "DATA_USE_APPROVED_SOURCES",
      policy
        .providerSettingsPreview({})
        .choices.map((c) => c.code)
        .join(","),
    );
    selectResolveWith = [
      { key: "dataUse.allowGreyArea", value: true },
      { key: "dataUse.allowNonCommercial", value: true },
    ];
    await policy.refreshDataUsePolicy();
    expect(policy.getGatedSourceIdsSync().size).toBe(0);
    let gatedAtFirstRead: string[] = [];
    mockDbSelect.mockImplementationOnce(() => {
      gatedAtFirstRead = [...policy.getGatedSourceIdsSync()];
      return makeSelectChain();
    });
    selectResolveWith = [
      { key: "dataUse.allowGreyArea", value: false },
      { key, value: false },
    ];
    await save({ "dataUse.allowGreyArea": false, [key]: false });
    expect(gatedAtFirstRead.sort()).toEqual(["grey-source", "nc-source"]);
    expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
  });
});

describe("remote credential writes", () => {
  const url = "/admin/settings/remote-bindings/" + "a".repeat(64) + "/credential";
  it("rejects unauthenticated writes before reading the vault", async () => {
    for (const method of ["PUT", "DELETE"] as const) {
      mockRequireAdmin.mockRejectedValueOnce(
        Object.assign(new Error("Authentication required"), { statusCode: 401 }),
      );
      const response = await app.inject({
        method,
        url,
        payload: method === "PUT" ? { token: "test-token", generation: null } : undefined,
      });
      expect(response.statusCode).toBe(401);
    }
    expect(mockDbSelect).not.toHaveBeenCalled();
    expect(mockWriteAuditLog).not.toHaveBeenCalled();
  });

  it("refuses a stale target without reflecting a credential", async () => {
    const token = "test-only-secret";
    const res = await app.inject({ method: "PUT", url, payload: { token, generation: null } });
    expect(res.statusCode).toBe(409);
    expect(res.body).not.toContain(token);
    expect(mockDbInsert).not.toHaveBeenCalled();
  });
  it("validates the token and generation before writing", async () => {
    for (const token of ["", "***", "Bearer bad", "bad\nvalue", "x".repeat(4097)]) {
      const res = await app.inject({ method: "PUT", url, payload: { token, generation: null } });
      expect(res.statusCode).toBe(400);
      if (token) expect(res.body).not.toContain(token);
    }
    const res = await app.inject({ method: "DELETE", url });
    expect(res.statusCode).toBe(400);
  });
});
