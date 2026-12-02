import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { trustProxyConfig } from "../../server-wiring";
import { RateLimiter, statusPublicApiLimit } from "../rate-limit";

afterEach(() => {
  vi.useRealTimers();
});

function buildApp(
  limiter: RateLimiter,
  opts: {
    trustProxy?: boolean | string | string[] | ((address: string, hop: number) => boolean);
  } = {},
) {
  const app = Fastify({ trustProxy: opts.trustProxy ?? false });
  app.get("/ping", { preHandler: [limiter.preHandler()] }, async () => ({ ok: true }));
  return app;
}

describe("RateLimiter", () => {
  it("forgets an idle client within three windows of a minute, with no other client arriving", async () => {
    vi.useFakeTimers();
    const limiter = new RateLimiter({
      max: 5,
      windowMs: 60_000,
      keyFn: (request) => String(request.headers["x-key"]),
    });
    // An idle limiter holds no timer; one sweep timer runs while it holds clients.
    expect(vi.getTimerCount()).toBe(0);
    const hook = limiter.preHandler();
    const hit = (key: string) => hook({ headers: { "x-key": key } } as never, {} as never);
    const bucketCount = () =>
      (limiter as unknown as { buckets: Map<string, unknown> }).buckets.size;

    await hit("idle");
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(bucketCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000 + 1);
    expect(bucketCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sweeps stale buckets when a new bucket arrives between timer runs", async () => {
    vi.useFakeTimers();
    const limiter = new RateLimiter({
      max: 5,
      windowMs: 3_600_000,
      keyFn: (request) => String(request.headers["x-key"]),
    });
    const hook = limiter.preHandler();
    const hit = (key: string) => hook({ headers: { "x-key": key } } as never, {} as never);
    const bucketCount = () =>
      (limiter as unknown as { buckets: Map<string, unknown> }).buckets.size;

    await hit("stale");
    // Two windows idle, before the hourly timer runs again.
    vi.setSystemTime(Date.now() + 2 * 3_600_000 + 1);
    await hit("fresh");

    expect(bucketCount()).toBe(1);
  });

  it("admits requests up to `max` then rejects with 429", async () => {
    const limiter = new RateLimiter({ max: 3, windowMs: 60_000 });
    const app = buildApp(limiter);

    for (let i = 0; i < 3; i++) {
      const res = await app.inject({ method: "GET", url: "/ping" });
      expect(res.statusCode).toBe(200);
    }
    const blocked = await app.inject({ method: "GET", url: "/ping" });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toBeDefined();

    await app.close();
    limiter.destroy();
  });

  it("buckets requests per resolved IP", async () => {
    const limiter = new RateLimiter({ max: 1, windowMs: 60_000 });
    const app = buildApp(limiter);

    // First client (default 127.0.0.1) — burns its single token.
    const a1 = await app.inject({ method: "GET", url: "/ping" });
    expect(a1.statusCode).toBe(200);
    const a2 = await app.inject({ method: "GET", url: "/ping" });
    expect(a2.statusCode).toBe(429);

    // Different remote address — gets its own bucket.
    const b1 = await app.inject({
      method: "GET",
      url: "/ping",
      remoteAddress: "10.0.0.2",
    });
    expect(b1.statusCode).toBe(200);

    await app.close();
    limiter.destroy();
  });

  it("uses the resolved client IP behind an explicitly trusted private proxy", async () => {
    // The bucket key is `req.ip`, which under `trustProxy` is the leftmost
    // X-Forwarded-For entry. Two real clients behind the same proxy must
    // therefore get separate buckets — otherwise rate limits collapse to a
    // single bucket per upstream proxy in deployment.
    const limiter = new RateLimiter({ max: 1, windowMs: 60_000 });
    const app = buildApp(limiter, { trustProxy: "uniquelocal" });

    const a = await app.inject({
      method: "GET",
      url: "/ping",
      remoteAddress: "10.0.0.5", // the proxy
      headers: { "x-forwarded-for": "198.51.100.1" }, // real client A
    });
    const b = await app.inject({
      method: "GET",
      url: "/ping",
      remoteAddress: "10.0.0.5",
      headers: { "x-forwarded-for": "198.51.100.2" }, // real client B
    });
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);

    // Same client A again → out of tokens.
    const aAgain = await app.inject({
      method: "GET",
      url: "/ping",
      remoteAddress: "10.0.0.5",
      headers: { "x-forwarded-for": "198.51.100.1" },
    });
    expect(aAgain.statusCode).toBe(429);

    await app.close();
    limiter.destroy();
  });

  it("keeps one bucket for a container on the extensions network whatever it forwards", async () => {
    vi.stubEnv("TRUST_PROXY_RANGES", "uniquelocal");
    const limiter = new RateLimiter({ max: 1, windowMs: 60_000 });
    const app = buildApp(limiter, { trustProxy: trustProxyConfig() });
    const hit = (forwarded: string) =>
      app.inject({
        method: "GET",
        url: "/ping",
        remoteAddress: "10.231.0.9",
        headers: { "x-forwarded-for": forwarded },
      });

    expect((await hit("198.51.100.1")).statusCode).toBe(200);
    expect((await hit("198.51.100.2")).statusCode).toBe(429);

    await app.close();
    limiter.destroy();
    vi.unstubAllEnvs();
  });
});

describe("public status limiter", () => {
  it("admits exactly 60 requests per minute before rejecting the next", async () => {
    statusPublicApiLimit.reset();
    const app = buildApp(statusPublicApiLimit);

    for (let index = 0; index < 60; index += 1) {
      expect((await app.inject({ method: "GET", url: "/ping" })).statusCode).toBe(200);
    }
    expect((await app.inject({ method: "GET", url: "/ping" })).statusCode).toBe(429);

    await app.close();
    statusPublicApiLimit.reset();
  });
});
