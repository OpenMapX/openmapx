import { describe, expect, it, vi } from "vitest";
import {
  maptilerDailyBudget,
  openWeatherMapDailyBudget,
  sharedAdmissionOf,
  spendDailyBudget,
} from "../provider-daily-budget";
import type { UpstreamRuntime } from "../upstream-runtime";

describe("maptilerDailyBudget", () => {
  it("is off unless the operator sets a limit", () => {
    expect(maptilerDailyBudget(null, {})).toBeNull();
    expect(maptilerDailyBudget(null, { MAPTILER_DAILY_REQUEST_LIMIT: "0" })).toBeNull();
    expect(maptilerDailyBudget(null, { MAPTILER_DAILY_REQUEST_LIMIT: "5" })).not.toBeNull();
  });

  it("counts every caller against the one shared MapTiler counter", async () => {
    const admitSharedRequest = vi.fn(async () => ({ allowed: true as const, remaining: 4 }));
    const runtime = { admitSharedRequest } as unknown as UpstreamRuntime;
    const budget = maptilerDailyBudget(sharedAdmissionOf(runtime), {
      MAPTILER_DAILY_REQUEST_LIMIT: "5",
    });

    expect(await budget?.admit()).toEqual({ allowed: true });
    expect(admitSharedRequest).toHaveBeenCalledWith({
      scope: "provider-daily-budget",
      key: "maptiler",
      policy: { id: "daily", limit: 5, durationMs: 86_400_000, minIntervalMs: 0 },
    });
  });

  it("has no shared admission without a store", () => {
    expect(sharedAdmissionOf(undefined)).toBeNull();
    expect(sharedAdmissionOf({} as UpstreamRuntime)).toBeNull();
  });
});

describe("openWeatherMapDailyBudget", () => {
  const admitted = async (apiKey: string, env: Record<string, string> = {}) => {
    const admitSharedRequest = vi.fn(async (_input: { key: string; policy?: unknown }) => ({
      allowed: true as const,
      remaining: null,
    }));
    await openWeatherMapDailyBudget({ admitSharedRequest }, apiKey, env).admit();
    return admitSharedRequest.mock.calls[0]?.[0];
  };

  it("gives each key a budget of its own without storing the key", async () => {
    const first = await admitted("first-key");
    expect(first?.key).toMatch(/^openweathermap:[0-9a-f]{16}$/);
    expect((await admitted("first-key"))?.key).toBe(first?.key);
    expect((await admitted("second-key"))?.key).not.toBe(first?.key);
  });

  it("fits the free plan unless the operator sets a limit", async () => {
    const limit = { OPENWEATHERMAP_DAILY_REQUEST_LIMIT: "7" };
    expect(await admitted("key")).toMatchObject({ policy: { limit: 32_000 } });
    expect(await admitted("key", limit)).toMatchObject({ policy: { limit: 7 } });
  });
});

describe("spendDailyBudget", () => {
  it("throws when the budget is spent and logs it once", async () => {
    const warn = vi.fn();
    const budget = openWeatherMapDailyBudget(
      {
        admitSharedRequest: async () => ({
          allowed: false,
          reason: "quota",
          retryAfterMs: 60_000,
        }),
      },
      "key",
      {},
    );
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(spendDailyBudget(budget, "OpenWeatherMap", { warn })).rejects.toMatchObject({
        status: 429,
        code: "quota_exhausted",
        retryAfterSeconds: 60,
      });
    expect(warn).toHaveBeenCalledOnce();
  });
});
