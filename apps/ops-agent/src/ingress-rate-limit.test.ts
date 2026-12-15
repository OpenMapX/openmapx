import { afterEach, expect, it, vi } from "vitest";
import { buildOpsAgentServer } from "./server";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("limits the actual server ingress before authentication and JSON parsing", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  let tokenReads = 0;
  const app = buildOpsAgentServer({
    tokens: {
      get api() {
        tokenReads++;
        return "a".repeat(43);
      },
      "data-manager": "b".repeat(43),
    },
  });
  cleanups.push(() => app.close());
  for (let index = 0; index < 6000; index++) {
    const response = await app.inject({ method: "POST", url: "/v1/operations", payload: {} });
    expect(response.statusCode).toBe(401);
  }
  const before = tokenReads;
  const operation = await app.inject({
    method: "POST",
    url: "/v1/operations",
    headers: { authorization: `Bearer ${"a".repeat(43)}`, "content-type": "application/json" },
    payload: "{",
  });
  expect(operation.statusCode).toBe(429);
  expect(Number(operation.headers["retry-after"])).toBeGreaterThan(0);
  const authenticated = await app.inject({
    method: "POST",
    url: "/v1/operations",
    headers: { authorization: `Bearer ${"a".repeat(43)}` },
    payload: {},
  });
  expect(authenticated.statusCode).toBe(429);
  expect(tokenReads).toBe(before);
  vi.setSystemTime(Date.now() + 60000);
  expect(
    (await app.inject({ method: "POST", url: "/v1/operations", payload: {} })).statusCode,
  ).toBe(401);
});
