import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockAdminSession } from "../../test/auth.js";

const session = mockAdminSession();

vi.mock("../../utils/require-admin", () => ({
  requireAdmin: async () => session,
  getAdminSession: () => session,
}));
vi.mock("../../utils/audit-log", () => ({ writeAuditLog: vi.fn().mockResolvedValue(undefined) }));
const storedReports = vi.fn(async () => []);
vi.mock("../../db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: () => storedReports() }) }) }) },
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
  for (const limiter of Object.values(limits)) {
    if (limiter instanceof limits.RateLimiter) limiter.reset();
  }
});

afterEach(() => vi.useRealTimers());
afterAll(() => app?.close());

const check = () => app.inject({ method: "POST", url: "/admin/system/updates/check" });

describe("admin diagnostics admission", () => {
  it("does not offer an update check", async () => {
    expect((await check()).statusCode).toBe(404);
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
    expect((await check()).statusCode).toBe(404);
  });
});
