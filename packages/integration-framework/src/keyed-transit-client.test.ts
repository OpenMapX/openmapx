import { expect, it, vi } from "vitest";
import type { IntegrationContext } from "./context";
import { createKeyedTransitClient } from "./keyed-transit-client";
import { classifyProviderFailure } from "./provider-execution";
import { createMockIntegrationContext, fakeHttpClient, httpStatus } from "./testing";
import type { UpstreamRuntime } from "./upstream-runtime";

function fixture(withStore = true, apiKey = "example", origin = "https://example.test") {
  const response = { ok: true };
  const request = vi.fn((): unknown => response);
  const defer = vi
    .fn<NonNullable<UpstreamRuntime["deferSharedRequests"]>>()
    .mockResolvedValue(undefined);
  const admit = vi
    .fn<NonNullable<UpstreamRuntime["admitSharedRequest"]>>()
    .mockResolvedValue({ allowed: true, remaining: null });
  const denied = new Set<string>();
  const mock = createMockIntegrationContext({
    id: "test-transit",
    config: { apiKey },
    http: fakeHttpClient(request),
  });
  let retire: () => Promise<void> = async () => {};
  const ctx: IntegrationContext = {
    ...mock,
    onShutdown(fn) {
      retire = fn;
    },
    getDisallowedSourceIds: async () => denied,
    upstreamRuntime: withStore
      ? {
          admitSharedRequest: admit,
          deferSharedRequests: defer,
          read: vi.fn(),
          write: vi.fn(),
          acquireLease: vi.fn(),
          releaseLease: vi.fn(),
          consumeQuota: vi.fn(),
        }
      : undefined,
  };
  const client = createKeyedTransitClient(ctx, {
    origin,
    sourceId: "source",
    credential: { header: "key" },
    policy: { id: "test", limit: 1, durationMs: 60000, minIntervalMs: 0 },
  });
  return { client, request, admit, denied, retire, defer };
}

it("keeps the same account's quota across reloads without linking the same token across origins", async () => {
  const keyFor = async (apiKey: string, origin = "https://one.test") => {
    const f = fixture(true, apiKey, origin);
    f.request.mockReturnValueOnce("{}");
    await f.client.get(origin + "/routes");
    const [identity] = f.admit.mock.calls[0] ?? [];
    return identity?.key;
  };
  const first = await keyFor("private-token");
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  expect(await keyFor("private-token")).toBe(first);
  expect(await keyFor("different-token")).not.toBe(first);
  expect(await keyFor("private-token", "https://two.test")).not.toBe(first);
});

it("binds admission to one HTTPS origin and refuses requests without a store", async () => {
  const off = fixture(false);
  await expect(off.client.get("https://example.test/routes")).rejects.toThrow();
  expect(off.request).not.toHaveBeenCalled();
  const f = fixture();
  await expect(f.client.get("https://other.invalid/routes")).rejects.toThrow();
  expect(f.admit).not.toHaveBeenCalled();
  expect(f.request).not.toHaveBeenCalled();
});

it("rechecks policy after the quota slot is reserved", async () => {
  const f = fixture();
  f.admit.mockImplementationOnce(async () => {
    f.denied.add("source");
    return { allowed: true, remaining: null };
  });
  await expect(f.client.get("https://example.test/routes")).rejects.toThrow();
  expect(f.request).not.toHaveBeenCalled();
});

it("discards the result of a late transport after shutdown", async () => {
  const f = fixture();
  f.request.mockImplementationOnce(() => {
    void f.retire();
    return { ok: true };
  });
  await expect(f.client.get("https://example.test/routes")).rejects.toThrow();
  expect(f.request).toHaveBeenCalledTimes(1);
});

it.each(["quota", "spacing", "cooldown", "store_unavailable"] as const)(
  "classifies an admission refusal for %s",
  async (reason) => {
    const f = fixture();
    f.admit.mockResolvedValueOnce({ allowed: false, reason, retryAfterMs: null });
    const error = await f.client.get("https://example.test/routes").catch((e) => e);
    expect(classifyProviderFailure(error)).toBe(
      reason === "store_unavailable" ? "connection" : "quota",
    );
    expect(f.request).not.toHaveBeenCalled();
  },
);
it("does not count policy exclusions as outages", async () => {
  const f = fixture();
  f.denied.add("test-transit");
  const error = await f.client.get("https://example.test/routes").catch((e) => e);
  expect(classifyProviderFailure(error)).toBe("policy");
  expect(f.admit).not.toHaveBeenCalled();
});
it("shares Retry-After before a fallback can reach the same account", async () => {
  const f = fixture();
  f.request.mockReturnValueOnce(httpStatus(429, { "retry-after": "121" }));
  const error = await f.client.get("https://example.test/routes").catch((e) => e);
  expect(classifyProviderFailure(error)).toBe("quota");
  expect(f.defer).toHaveBeenCalledWith(
    expect.objectContaining({ delayMs: 121000, scope: "https://example.test" }),
  );
  expect(f.request).toHaveBeenCalledWith(
    expect.objectContaining({
      options: expect.objectContaining({ redirect: "error", discardErrorBody: true }),
    }),
  );
});

it("retains a throttle if the shared cooldown write fails and admission recovers", async () => {
  const f = fixture();
  const clock = vi.spyOn(Date, "now").mockReturnValue(10000);
  try {
    f.request
      .mockReturnValueOnce(httpStatus(429, { "retry-after": "60" }))
      .mockReturnValueOnce("{}");
    f.defer.mockRejectedValueOnce(new Error("lost connection"));
    const url = "https://example.test/routes";
    await expect(f.client.get(url)).rejects.toMatchObject({ status: 429 });
    const fallback = await f.client.get("https://example.test/departures").catch((e) => e);
    expect(classifyProviderFailure(fallback)).toBe("quota");
    expect(f.request).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(70000);
    await expect(f.client.get(url)).resolves.toEqual({});
    expect(f.request).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

it.each([
  [
    { "retry-after": "Wed, 21 Oct 2015 07:28:30 GMT", date: "Wed, 21 Oct 2015 07:28:00 GMT" },
    30_000,
  ],
  [{ "retry-after": "9007199254740" }, 60_000],
] as const)("uses the server clock and safe cooldowns for %o", async (headers, delayMs) => {
  const f = fixture();
  f.request.mockReturnValueOnce(httpStatus(429, headers));
  await expect(f.client.get("https://example.test/routes")).rejects.toMatchObject({ status: 429 });
  expect(f.defer).toHaveBeenCalledWith(expect.objectContaining({ delayMs }));
  expect(f.request).toHaveBeenCalledWith(
    expect.objectContaining({
      options: expect.objectContaining({
        responseHeaders: expect.arrayContaining(["date", "retry-after"]),
      }),
    }),
  );
});
