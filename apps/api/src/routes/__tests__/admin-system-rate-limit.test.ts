import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockAdminSession } from "../../test/auth.js";

// Real route + real rate limiters; only auth, audit, the operations agent and job storage
// are stubbed so the update check and diagnostics admission is exercised end to end.
const session = mockAdminSession();
const enqueue = vi.fn();
const findActive = vi.fn();
const inspection = {
  dockerReachable: true,
  composeReady: true,
  maintenanceReady: true,
  release: { availableReleaseId: "release-123", availableDigest: "a".repeat(64) },
  services: [],
};

vi.mock("../../utils/require-admin", () => ({
  requireAdmin: async () => session,
  getAdminSession: () => session,
}));
vi.mock("../../utils/audit-log", () => ({ writeAuditLog: vi.fn().mockResolvedValue(undefined) }));
const storedReports = vi.fn(async () => []);
vi.mock("../../db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: () => storedReports() }) }) }) },
}));
vi.mock("../../services/ops-client", () => ({
  createApiOpsClient: () => ({}),
  createDurableOpsKey: () => `opk1_${"a".repeat(43)}`,
  executeAndWait: async () => inspection,
}));
vi.mock("../../services/job-runner", () => ({
  jobRunner: {
    enqueue: (...args: unknown[]) => enqueue(...args),
    findActive: (...args: unknown[]) => findActive(...args),
  },
}));

let app: FastifyInstance;
let limits: typeof import("../../utils/rate-limit");

beforeAll(async () => {
  limits = await import("../../utils/rate-limit");
  const { adminSystemRoute } = await import("../admin-system");
  app = Fastify({ logger: false });
  await app.register(adminSystemRoute);
  await app.ready();
});

beforeEach(() => {
  // Only Date is faked so Fastify's own scheduling keeps working.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-23T08:00:00.000Z"));
  enqueue.mockReset().mockResolvedValueOnce("job-check").mockResolvedValue("job-diagnostics");
  findActive.mockReset().mockResolvedValue(null);
  for (const limiter of Object.values(limits)) {
    if (limiter instanceof limits.RateLimiter) limiter.reset();
  }
});

afterEach(() => vi.useRealTimers());
afterAll(() => app?.close());

const check = () => app.inject({ method: "POST", url: "/admin/system/updates/check" });
const diagnose = () => app.inject({ method: "POST", url: "/admin/system/diagnostics" });

describe("admin update admission", () => {
  it("lets a completed check be followed by diagnostics immediately, one request per action", async () => {
    const checked = await check();
    expect(checked.statusCode).toBe(200);
    expect(checked.json().jobId).toBe("job-check");

    const diagnosed = await diagnose();
    expect(diagnosed.statusCode).toBe(200);
    expect(diagnosed.json().jobId).toBe("job-diagnostics");
    expect(enqueue.mock.calls.map((call) => call[0])).toEqual([
      "system.update",
      "system.diagnostics.collect",
    ]);
  });

  it("still throttles repeated checks and repeated diagnostics with Retry-After", async () => {
    await check();
    await diagnose();
    enqueue.mockClear();

    for (const request of [check, diagnose]) {
      const rejected = await request();
      expect(rejected.statusCode).toBe(429);
      expect(rejected.headers["retry-after"]).toBe("30");
      expect(rejected.json()).toEqual({ error: "Too many requests", retryAfter: 30 });
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("admits each action again once its 30 second window refills", async () => {
    await check();
    await diagnose();
    vi.setSystemTime(new Date("2026-10-23T08:00:30.000Z"));
    enqueue.mockClear();

    expect((await check()).statusCode).toBe(200);
    expect((await diagnose()).statusCode).toBe(200);
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it("keeps the active-job guard authoritative once admission permits", async () => {
    findActive.mockResolvedValue({ id: "check-running", status: "running" });
    const checked = await check();
    expect(checked.statusCode).toBe(409);
    expect(checked.json().jobId).toBe("check-running");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    "/admin/system/updates/apply",
    "/admin/system/updates/finish",
    "/admin/system/updates/revert",
    "/admin/system/converge",
  ])("answers POST %s with 404 without spending the maintenance bucket", async (url) => {
    expect((await app.inject({ method: "POST", url, payload: {} })).statusCode).toBe(404);
    expect((await diagnose()).statusCode).toBe(200);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(
      "system.diagnostics.collect",
      { report: false },
      session.user.id,
    );
  });

  it("limits report downloads per administrator apart from the maintenance bucket", async () => {
    const download = () =>
      app.inject({
        method: "GET",
        url: "/admin/system/diagnostics/00000000-0000-4000-8000-000000000001/report",
      });
    for (let attempt = 0; attempt < 12; attempt += 1)
      expect((await download()).statusCode).toBe(404);
    const limited = await download();
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();
    expect(storedReports).toHaveBeenCalledTimes(12);
    expect((await check()).statusCode).toBe(200);
  });
});
