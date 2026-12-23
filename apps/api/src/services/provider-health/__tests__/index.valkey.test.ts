import {
  ProviderTimeoutError,
  runWithProviderHealth,
} from "@openmapx/integration-framework/provider-execution";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDisposableValkeyFixture } from "../../__tests__/support/disposable-valkey-fixture";
import { ProviderHealth } from "../index.js";

// Positive mode executes the actual registered Lua; no provider URLs or operator stores are consulted.
describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "ProviderHealth on pinned disposable Valkey",
  () => {
    let fixture: Awaited<ReturnType<typeof createDisposableValkeyFixture>>;
    beforeAll(async () => {
      fixture = await createDisposableValkeyFixture();
    }, 60_000);
    afterAll(async () => {
      await fixture?.stop();
    }, 30_000);
    beforeEach(async () => {
      await fixture.client.flushdb();
    });

    it.each([
      ["routing-local", "geocoding-local"],
      ["geocoding-local", "routing-local"],
    ])("gives %s one attempt per cooldown without delaying %s", async (id, other) => {
      let now = Date.now();
      const health = await ProviderHealth.init({ redis: fixture.client, now: () => now });
      const fail = () =>
        runWithProviderHealth(health, id, async () => {
          throw new ProviderTimeoutError();
        });
      await expect(fail()).rejects.toBeInstanceOf(ProviderTimeoutError);
      expect(await health.isHealthy(id)).toBe(false);
      expect(await runWithProviderHealth(health, other, async () => "ok")).toBe("ok");
      now += 300_000;
      await expect(fail()).rejects.toBeInstanceOf(ProviderTimeoutError);
      now += 300_000;
      expect(await health.isHealthy(id)).toBe(false);
      now += 300_000;
      // Admission refused the trial. A real request can still take it immediately.
      await expect(
        runWithProviderHealth(
          health,
          id,
          async () => [],
          async () => {
            throw new Error("quota");
          },
        ),
      ).rejects.toThrow("quota");
      await runWithProviderHealth(health, id, async () => {
        expect(await health.isHealthy(id)).toBe(false);
        return [];
      });
      expect(await health.getSnapshot(id)).toMatchObject({
        state: "degraded",
        failureCount: 2,
        successCount: 1,
      });
    });

    it("degrades at two consecutive counted failures and at a 25% window rate", async () => {
      const health = await ProviderHealth.init({ redis: fixture.client });
      await health.recordFailure("consecutive", 10, "timeout");
      expect((await health.getSnapshot("consecutive")).state).toBe("healthy");
      await health.recordFailure("consecutive", 10, "connection");
      expect((await health.getSnapshot("consecutive")).state).toBe("degraded");

      await health.recordSuccess("rate", 10);
      await health.recordSuccess("rate", 10);
      await health.recordSuccess("rate", 10);
      await health.recordFailure("rate", 10, "invalid_payload");
      expect((await health.getSnapshot("rate")).state).toBe("degraded");
    });

    it("opens above 50% with enough samples or at five consecutive failures", async () => {
      const health = await ProviderHealth.init({ redis: fixture.client, minSampleSize: 4 });
      await health.recordSuccess("rate", 10);
      await health.recordFailure("rate", 10, "timeout");
      await health.recordFailure("rate", 10, "timeout");
      await health.recordFailure("rate", 10, "timeout");
      expect((await health.getSnapshot("rate")).state).toBe("open");

      // Keep the rate rule below its minimum sample size so only the streak can open this provider.
      const streak = await ProviderHealth.init({ redis: fixture.client, minSampleSize: 10 });
      for (let index = 0; index < 4; index++)
        await streak.recordFailure("streak", 10, "upstream_5xx");
      expect((await streak.getSnapshot("streak")).state).toBe("degraded");
      await streak.recordFailure("streak", 10, "upstream_5xx");
      expect((await streak.getSnapshot("streak")).state).toBe("open");
    });

    it("excludes valid empty, policy, input and quota from circuit failures", async () => {
      const health = await ProviderHealth.init({ redis: fixture.client });
      await health.recordSuccess("safe", 10);
      for (const outcome of ["valid_empty", "policy", "input", "quota"] as const) {
        await health.recordFailure("safe", 10, outcome, "operator detail");
      }
      const snapshot = await health.getSnapshot("safe");
      expect(snapshot).toMatchObject({
        state: "healthy",
        successCount: 1,
        failureCount: 4,
        countedFailureCount: 0,
      });
      expect(snapshot.lastOperatorMessage).toBe("operator detail");
    });

    it("retains a provider's first non-counted outcome without an invalid-record fallback", async () => {
      const health = await ProviderHealth.init({ redis: fixture.client });
      await health.recordFailure("fresh", 10, "valid_empty", "no departures");
      expect(await health.getSnapshot("fresh")).toMatchObject({
        state: "healthy",
        failureCount: 1,
        countedFailureCount: 0,
        lastOperatorMessage: "no departures",
      });
    });

    it("never opens the circuit on repeated caller input", async () => {
      const health = await ProviderHealth.init({ redis: fixture.client });
      for (let index = 0; index < 12; index++)
        await health.recordFailure("lookup", 10, "input", "Unknown stop identifier");
      expect(await health.getSnapshot("lookup")).toMatchObject({
        state: "healthy",
        failureCount: 12,
        countedFailureCount: 0,
      });
      expect(await health.isHealthy("lookup")).toBe(true);
    });

    it("releases a cancelled probe's lease without recording an outcome", async () => {
      let now = 1_700_000_000_000;
      const options = { redis: fixture.client, now: () => now, cooldownsMs: [100] };
      const health = await ProviderHealth.init(options);
      const other = await ProviderHealth.init(options);
      for (let index = 0; index < 5; index++)
        await health.recordFailure("probe", 10, "auth", "credential rejected");
      now += 101;
      expect(await health.isHealthy("probe")).toBe(true);
      expect(await other.isHealthy("probe")).toBe(false);
      const before = await fixture.client.get("provider:health:probe");
      const token = health.heldProbe("probe") as string;

      await health.recordFailure("probe", 900, "caller_cancelled", "provider call cancelled");
      expect(await fixture.client.get("provider:health:probe")).toBe(before);
      await health.releaseProbe("probe", token);

      expect(await fixture.client.get("provider:health:probe")).toBe(before);
      expect(await fixture.client.exists("provider:health-probe:probe")).toBe(0);
      // Another process can probe at once.
      expect(await other.isHealthy("probe")).toBe(true);
      // A stale token never deletes the new owner's lease.
      await health.releaseProbe("probe", token);
      expect(await fixture.client.exists("provider:health-probe:probe")).toBe(1);
    });

    it("leases one half-open probe, escalates cooldowns, and recovers after three successes", async () => {
      let now = 1_700_000_000_000;
      const redis = fixture.client;
      const options = {
        redis,
        now: () => now,
        cooldownsMs: [100, 200, 400, 800, 1_600],
      };
      const first = await ProviderHealth.init(options);
      const second = await ProviderHealth.init(options);
      for (let index = 0; index < 5; index++) await first.recordFailure("acme", 10, "timeout");
      const initial = await first.getSnapshot("acme");
      expect(Date.parse(initial.retryAt as string) - now).toBe(100);

      now += 101;
      expect(await first.isHealthy("acme")).toBe(true);
      expect(await second.isHealthy("acme")).toBe(false);
      await first.recordFailure("acme", 10, "timeout");
      const reopened = await first.getSnapshot("acme");
      expect(Date.parse(reopened.retryAt as string) - now).toBe(200);

      now += 201;
      expect(await first.isHealthy("acme")).toBe(true);
      await first.recordSuccess("acme", 20);
      expect((await first.getSnapshot("acme")).state).toBe("degraded");
      await first.recordSuccess("acme", 20);
      await first.recordSuccess("acme", 20);
      expect((await first.getSnapshot("acme")).state).toBe("healthy");
    });

    it("keeps the delay when calls that were already in flight fail", async () => {
      let now = 1_700_000_000_000;
      const health = await ProviderHealth.init({
        redis: fixture.client,
        now: () => now,
        cooldownsMs: [100, 200, 400, 800, 1_600],
      });
      const retryAt = async () =>
        Date.parse((await health.getSnapshot("busy")).retryAt as string) - 1_700_000_000_000;
      await health.recordFailure("busy", 10, "timeout", "", true);
      expect(await retryAt()).toBe(100);

      now += 10;
      for (let index = 0; index < 4; index++)
        await health.recordFailure("busy", 10, "timeout", "", true);
      await health.recordFailure("busy", 10, "auth");
      expect(await retryAt()).toBe(100);
      expect(await health.getSnapshot("busy")).toMatchObject({ state: "open", failureCount: 6 });

      now += 91;
      expect(await health.isHealthy("busy")).toBe(true);
      await health.recordFailure("busy", 10, "timeout", "", true);
      expect(await retryAt()).toBe(101 + 200);
    });

    it("stays open when the trial fails for another reason", async () => {
      let now = 1_700_000_000_000;
      const health = await ProviderHealth.init({
        redis: fixture.client,
        now: () => now,
        cooldownsMs: [100, 200],
      });
      await health.recordFailure("trial", 10, "timeout", "", true);
      now += 101;
      expect(await health.isHealthy("trial")).toBe(true);
      await health.recordFailure("trial", 10, "auth", "credential rejected");

      const snapshot = await health.getSnapshot("trial");
      expect(snapshot.state).toBe("open");
      expect(Date.parse(snapshot.retryAt as string) - now).toBe(200);
    });

    it("lists a provider that has only ever succeeded", async () => {
      const health = await ProviderHealth.init({ redis: fixture.client });
      await health.recordSuccess("new", 10);
      expect((await health.peekMany(["new"])).get("new")).toMatchObject({
        status: "observed",
        snapshot: { state: "healthy", successCount: 1, lastFailureAt: null, retryAt: null },
      });
    });
  },
);
