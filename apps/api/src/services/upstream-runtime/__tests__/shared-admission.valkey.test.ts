import { randomUUID } from "node:crypto";
import { itemAt } from "@openmapx/core/item-at";
import Redis from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDisposableValkeyFixture } from "../../__tests__/support/disposable-valkey-fixture";
import { createRedisUpstreamRuntime, type UpstreamRedisClient } from "../index";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "shared admission with actual Valkey Lua",
  () => {
    let fixture: Awaited<ReturnType<typeof createDisposableValkeyFixture>>;
    let redis: Redis;
    const namespace = `admission-test-${randomUUID()}`;
    const runtime = (integrationId: string, ns = namespace) =>
      createRedisUpstreamRuntime(redis as unknown as UpstreamRedisClient, {
        namespace: ns,
        integrationId,
        now: () => 0,
      });
    const identity = (key = randomUUID()) => ({ scope: "https://entur.test/client", key });
    const policy = { id: "trip", limit: 2, durationMs: 60_000, minIntervalMs: 0 };
    beforeAll(async () => {
      fixture = await createDisposableValkeyFixture();
      // Admission keys are built inside Lua from raw arguments, which keyPrefix does not rewrite.
      redis = new Redis({ ...fixture.options, keyPrefix: "", maxRetriesPerRequest: 0 });
      await redis.connect();
    }, 60_000);
    afterAll(async () => {
      redis?.disconnect();
      await fixture?.stop();
    }, 30_000);

    it("preserves leases, quota and cooldowns when the cache evicts live keys", async () => {
      const cache = await createDisposableValkeyFixture();
      try {
        await cache.client.config("SET", "maxmemory-policy", "volatile-lru");
        await cache.client.config("SET", "maxmemory", "4mb");
        const subject = createRedisUpstreamRuntime(redis as unknown as UpstreamRedisClient, {
          namespace,
          integrationId: "pressure",
          cache: cache.client as unknown as UpstreamRedisClient,
          now: () => 0,
        });
        const target = identity();
        const limited = identity();
        const quota = {
          bucket: "tiles",
          cost: 1,
          windows: [{ id: "minute", limit: 1, durationMs: 120_000 }],
        };
        expect((await subject.consumeQuota(quota)).allowed).toBe(true);
        expect(await subject.acquireLease("build", 120_000)).toBeTruthy();
        await subject.deferSharedRequests({ ...target, delayMs: 120_000 });
        const request = { ...limited, policy: { ...policy, limit: 1, durationMs: 120_000 } };
        expect((await subject.admitSharedRequest(request)).allowed).toBe(true);

        const payload = "x".repeat(64 * 1024);
        for (let index = 0; index < 96; index++) {
          await subject.write(String(index), payload, {
            softMs: 30_000,
            hardMs: 60_000,
            staleIfErrorMs: 120_000,
          });
        }
        expect(await cache.client.info("stats")).toMatch(/evicted_keys:[1-9]/);
        expect((await subject.consumeQuota(quota)).allowed).toBe(false);
        expect(await subject.acquireLease("build", 120_000)).toBeNull();
        expect(await subject.admitSharedRequest(target)).toMatchObject({
          allowed: false,
          reason: "cooldown",
        });
        expect(await subject.admitSharedRequest(request)).toMatchObject({
          allowed: false,
          reason: "quota",
        });
      } finally {
        await cache.stop();
      }
    }, 60_000);

    it("shares concurrent admission across distinct integration runtimes and isolates namespace/client/family", async () => {
      const target = identity();
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          runtime(String(i)).admitSharedRequest({ ...target, policy }),
        ),
      );
      expect(results.filter((r) => r.allowed)).toHaveLength(2);
      expect(results.filter((r) => !r.allowed)).toHaveLength(18);
      for (const request of [
        runtime("other", `${namespace}-other`).admitSharedRequest({ ...target, policy }),
        runtime("other").admitSharedRequest({
          ...target,
          scope: "https://entur.test/other-client",
          policy,
        }),
        runtime("other").admitSharedRequest({ ...target, key: "other-family", policy }),
      ])
        expect(await request).toEqual({ allowed: true, remaining: 1 });
    });

    it("starts the window at first admission rather than the wall-clock boundary, ignoring client clock", async () => {
      const subject = runtime("one");
      const target = identity();
      const window = { ...policy, limit: 1, durationMs: 1_000 };
      // Place the first request late in a server wall-clock second.
      while (true) {
        const [seconds, microseconds] = await redis.time();
        const phase = (Number(seconds) * 1_000 + Math.floor(Number(microseconds) / 1_000)) % 1_000;
        if (phase >= 800 && phase < 900) break;
        await pause(15);
      }
      expect(await subject.admitSharedRequest({ ...target, policy: window })).toEqual({
        allowed: true,
        remaining: 0,
      });
      await pause(250);
      expect(await subject.admitSharedRequest({ ...target, policy: window })).toMatchObject({
        allowed: false,
        reason: "quota",
      });
      await pause(800);
      expect(await subject.admitSharedRequest({ ...target, policy: window })).toEqual({
        allowed: true,
        remaining: 0,
      });
    });

    it("starts even a very long first window at server time", async () => {
      const subject = runtime("one");
      const target = identity();
      const long = { ...policy, limit: 1, durationMs: 3_000_000_000_000 };
      expect(await subject.admitSharedRequest({ ...target, policy: long })).toEqual({
        allowed: true,
        remaining: 0,
      });
      const denied = await subject.admitSharedRequest({ ...target, policy: long });
      expect(denied).toMatchObject({ allowed: false, reason: "quota" });
      if (!denied.allowed) expect(denied.retryAfterMs).toBeGreaterThan(2_999_999_999_000);
    });

    it("preserves maximum safe integer quota remaining exactly", async () => {
      const subject = runtime("one");
      const target = identity();
      const maximum = { ...policy, limit: Number.MAX_SAFE_INTEGER };
      expect(await subject.admitSharedRequest({ ...target, policy: maximum })).toEqual({
        allowed: true,
        remaining: 9_007_199_254_740_990,
      });
      expect(await subject.admitSharedRequest({ ...target, policy: maximum })).toEqual({
        allowed: true,
        remaining: 9_007_199_254_740_989,
      });
    });

    it("preserves large denial intervals exactly against server time", async () => {
      const dedicated = `${namespace}-exact-denial`;
      const subject = createRedisUpstreamRuntime(
        {
          get: (key) => redis.get(key),
          set: async () => null,
          async eval(script, numberOfKeys, ...args) {
            const transaction = await redis
              .multi()
              .time()
              .eval(script, numberOfKeys, ...args)
              .time()
              .exec();
            if (!transaction || transaction.some(([error]) => error))
              throw new Error("Store failure");
            const milliseconds = (value: unknown) => {
              if (!Array.isArray(value)) throw new Error("Unexpected server time");
              return Number(value[0]) * 1_000 + Math.floor(Number(value[1]) / 1_000);
            };
            before = milliseconds(transaction[0]?.[1]);
            after = milliseconds(transaction[2]?.[1]);
            return transaction[1]?.[1];
          },
        },
        { namespace: dedicated, integrationId: "one" },
      );
      let before = 0;
      let after = 0;
      const target = identity();
      const long = { ...policy, limit: 1, durationMs: 4_000_000_000_000_033 };
      expect(await subject.admitSharedRequest({ ...target, policy: long })).toEqual({
        allowed: true,
        remaining: 0,
      });
      const keys = await redis.keys(`upstream-shared:${dedicated}:*`);
      expect(keys).toHaveLength(1);
      const fields = await redis.hgetall(itemAt(keys, 0));
      const start = Number(Object.entries(fields).find(([field]) => field.endsWith(":start"))?.[1]);
      const denied = await subject.admitSharedRequest({ ...target, policy: long });
      expect(denied).toMatchObject({ allowed: false, reason: "quota" });
      if (!denied.allowed) {
        expect(denied.retryAfterMs).toBeGreaterThanOrEqual(start + long.durationMs - after);
        expect(denied.retryAfterMs).toBeLessThanOrEqual(start + long.durationMs - before);
      }
    });

    it("does not debit spacing rejection and keeps class windows separate", async () => {
      const subject = runtime("one");
      const target = identity();
      const spaced = { ...policy, minIntervalMs: 200 };
      expect(await subject.admitSharedRequest({ ...target, policy: spaced })).toEqual({
        allowed: true,
        remaining: 1,
      });
      expect(await subject.admitSharedRequest({ ...target, policy: spaced })).toMatchObject({
        allowed: false,
        reason: "spacing",
      });
      expect(
        await subject.admitSharedRequest({
          ...target,
          policy: { ...policy, id: "other", limit: 1 },
        }),
      ).toEqual({ allowed: true, remaining: 0 });
      await pause(220);
      expect(await subject.admitSharedRequest({ ...target, policy: spaced })).toEqual({
        allowed: true,
        remaining: 0,
      });
      expect(await subject.admitSharedRequest({ ...target, policy: spaced })).toMatchObject({
        allowed: false,
        reason: "quota",
      });
    });

    it("shares and maximizes cooldown across classes without inventing cooldown-only quota", async () => {
      const first = runtime("one");
      const second = runtime("two");
      const target = identity();
      expect(await first.admitSharedRequest(target)).toEqual({ allowed: true, remaining: null });
      await first.deferSharedRequests({ ...target, delayMs: 2_000 });
      await second.deferSharedRequests({ ...target, delayMs: 10 });
      const denied = await second.admitSharedRequest({ ...target, policy });
      expect(denied).toMatchObject({ allowed: false, reason: "cooldown" });
      if (!denied.allowed) expect(denied.retryAfterMs).toBeGreaterThan(1_000);
      await second.deferSharedRequests({ ...target, delayMs: 3_000 });
      const extended = await first.admitSharedRequest(target);
      expect(extended).toMatchObject({ allowed: false, reason: "cooldown" });
      if (!extended.allowed) expect(extended.retryAfterMs).toBeGreaterThan(2_500);
    });

    it("keeps long class TTL and shared quotas/cooldown through ordinary cache deletion", async () => {
      const dedicated = `${namespace}-ttl`;
      const subject = runtime("one", dedicated);
      const target = identity();
      await subject.admitSharedRequest({ ...target, policy: { ...policy, limit: 1 } });
      await subject.admitSharedRequest({
        ...target,
        policy: { ...policy, id: "short", durationMs: 1 },
      });
      await subject.deferSharedRequests({ ...target, delayMs: 100 });
      await subject.write("ordinary", {}, { softMs: 100, hardMs: 100, staleIfErrorMs: 100 });
      await redis.set(`int:${namespace}:ordinary`, "ordinary");
      await redis.set(`cache:${namespace}:ordinary`, "ordinary");
      const disposable = [
        ...(await redis.keys(`upstream:${dedicated}:*:cache:*`)),
        ...(await redis.keys(`int:${namespace}:*`)),
        ...(await redis.keys(`cache:${namespace}:*`)),
      ];
      if (disposable.length) await redis.del(...disposable);
      expect(await subject.admitSharedRequest(target)).toMatchObject({
        allowed: false,
        reason: "cooldown",
      });
      await pause(120);
      expect(
        await subject.admitSharedRequest({ ...target, policy: { ...policy, limit: 1 } }),
      ).toMatchObject({ allowed: false, reason: "quota" });
      const keys = await redis.keys(`upstream-shared:${dedicated}:*`);
      expect(keys).toHaveLength(1);
      expect(await redis.pttl(itemAt(keys, 0))).toBeGreaterThan(50_000);
    });

    it("releases a generic refresh lease only for its owning token across runtimes", async () => {
      const first = runtime("generic-leases");
      const second = runtime("generic-leases");
      const lease = await first.acquireLease("refresh", 60_000);
      expect(lease).not.toBeNull();
      expect(await second.acquireLease("refresh", 60_000)).toBeNull();
      await second.releaseLease("refresh", "not-owner");
      expect(await first.acquireLease("refresh", 60_000)).toBeNull();
      await first.releaseLease("refresh", lease?.token ?? "");
      expect(await second.acquireLease("refresh", 60_000)).not.toBeNull();
    });

    it("atomically consumes all generic quota windows without debiting a denial", async () => {
      let now = 10_000;
      const subject = createRedisUpstreamRuntime(redis as unknown as UpstreamRedisClient, {
        namespace,
        integrationId: "generic-quota",
        now: () => now,
      });
      const windows = [
        { id: "minute", limit: 50, durationMs: 60_000 },
        { id: "hour", limit: 1_800, durationMs: 3_600_000 },
      ] as const;
      expect(await subject.consumeQuota({ bucket: "openaq", cost: 49, windows })).toEqual({
        allowed: true,
        remaining: { minute: 1, hour: 1_751 },
        retryAt: null,
      });
      expect(await subject.consumeQuota({ bucket: "openaq", cost: 2, windows })).toEqual({
        allowed: false,
        remaining: { minute: 1, hour: 1_751 },
        retryAt: 60_000,
      });
      now = 60_001;
      expect(await subject.consumeQuota({ bucket: "openaq", cost: 2, windows })).toEqual({
        allowed: true,
        remaining: { minute: 48, hour: 1_749 },
        retryAt: null,
      });
    });
  },
);
