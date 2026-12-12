import { readFileSync } from "node:fs";
import { createTransitOrchestrator } from "@integrations/transit/orchestrator";
import { setup as setupTransitland } from "@integrations/transit-transitland/index";
import { itemAt } from "@openmapx/core/item-at";
import {
  classifyProviderFailure,
  createFallbackChain,
  type HostIntegrationContext,
  ProviderDeclinedError,
  type UpstreamRuntime,
} from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  fakeHttpClient,
  httpStatus,
} from "@openmapx/integration-framework/testing";
import type Redis from "ioredis";
import { describe, expect, it, vi } from "vitest";
import { ProviderHealth } from "../index.js";

/**
 * In-memory Redis double. The host computes whether an outcome counts toward
 * opening the circuit and passes that flag as the last transition argument;
 * the Lua script only ever opens a circuit on counted failures.
 */
class FakeRedis {
  readonly counted: string[] = [];

  defineCommand(name: string): void {
    (this as unknown as Record<string, unknown>)[name] = async (...args: string[]) => {
      if (name === "providerHealthTransition" && args[2] === "failure")
        this.counted.push(itemAt(args, args.length - 1));
      return "";
    };
  }

  async get(): Promise<string | null> {
    return null;
  }
}

const manifest = JSON.parse(
  readFileSync(
    new URL("../../../../../../integrations/transit-transitland/manifest.json", import.meta.url),
    "utf8",
  ),
);

function transitWithTransitland(
  health: ProviderHealth,
  http = fakeHttpClient(() => httpStatus(404)),
) {
  const integration = createMockIntegrationContext({
    id: "transit-transitland",
    manifest,
    config: { apiKey: "test-key" },
    http,
  });
  let delayed = false;
  setupTransitland({
    ...integration,
    upstreamRuntime: {
      admitSharedRequest: async () =>
        delayed ? { allowed: false, reason: "cooldown" } : { allowed: true },
      deferSharedRequests: async () => {
        delayed = true;
      },
    } as unknown as UpstreamRuntime,
  });
  const provider = integration.registered.transit[0];
  return createTransitOrchestrator({
    providerHealth: health,
    metricsRecorder: { recordProviderCall: vi.fn() },
    getDisallowedSourceIds: async () => new Set<string>(),
    getProviderOrder: () => [],
    getIntegrationsByDomain: (domain: string) =>
      domain === "transit" ? [{ manifest, providers: new Map([["transit", [provider]]]) }] : [],
  } as unknown as HostIntegrationContext);
}

describe("caller-supplied identifiers and the provider circuit", () => {
  it.each(["no-coverage", "no-data"] as const)(
    "keeps repeated %s declines visible without counting circuit failures",
    async (reason) => {
      const redis = new FakeRedis();
      const health = await ProviderHealth.init({ redis: redis as unknown as Redis });
      const recorded: Promise<void>[] = [];
      const diagnostics: unknown[] = [];
      const fallback = createFallbackChain(
        () => ["missing", "available"],
        async (provider) => {
          if (provider === "missing") throw new ProviderDeclinedError(reason);
          return "answer";
        },
        {
          onError: (provider, error) => {
            const outcome = classifyProviderFailure(error);
            diagnostics.push({
              provider,
              outcome,
              reason: (error as ProviderDeclinedError).reason,
            });
            recorded.push(health.recordFailure(provider, 1, outcome, (error as Error).message));
          },
        },
      );
      for (let attempt = 0; attempt < 8; attempt++)
        await expect(fallback()).resolves.toBe("answer");
      await Promise.all(recorded);
      expect(redis.counted).toEqual(Array(8).fill("0"));
      expect(diagnostics).toEqual(Array(8).fill({ provider: "missing", outcome: "input", reason }));
    },
  );
  it("guards invalid identifiers and cooldowns through the departures fallback", async () => {
    const redis = new FakeRedis();
    const health = await ProviderHealth.init({ redis: redis as unknown as Redis });
    const http = fakeHttpClient(() => httpStatus(429, { "retry-after": "30" }));
    const transit = transitWithTransitland(health, http);
    await transit.getRoutesForStop("tl:..").catch(() => undefined);
    expect(http.calls).toHaveLength(0);
    await transit.getRoutesForStop("tl:s-example").catch(() => undefined);
    expect(http.calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/v2/rest/routes"]);
    expect(redis.counted).not.toContain("1");
  });
  it("never counts repeated unknown stop ids, but counts a 404 on a fixed endpoint", async () => {
    const redis = new FakeRedis();
    const health = await ProviderHealth.init({ redis: redis as unknown as Redis });
    const http = fakeHttpClient(() => httpStatus(404));
    const transit = transitWithTransitland(health, http);

    for (let attempt = 0; attempt < 8; attempt++)
      await transit.getDepartures(`tl:s-bogus-${attempt}`, 30).catch(() => undefined);

    expect(redis.counted).toEqual(Array(8).fill("0"));

    await transit.getStopsInBbox([13.3, 52.4, 13.5, 52.6]).catch(() => undefined);
    expect(redis.counted.at(-1)).toBe("1");
    expect(http.calls).toHaveLength(9);
  });
});
