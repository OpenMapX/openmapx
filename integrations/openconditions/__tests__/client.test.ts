import {
  createMockIntegrationContext,
  fakeHttpClient,
} from "@openmapx/integration-framework/testing";
import { assert, describe, expect, test, vi } from "vitest";
import { createOpenConditionsClient } from "../client.js";
import { setup } from "../index.js";
import sourcesAnswer from "./fixtures/sources.json" with { type: "json" };
import { nth } from "./support.js";

const SERVICE = { url: "http://oc.test:4100/" };
const INGEST_URL = "http://openmapx-openconditions-ingest:4100";
const OPERATOR_TOKEN = "o".repeat(64);

describe("setup", () => {
  test("registers nothing and does not throw while the ingest service is not resolved", async () => {
    const get = vi.fn(async () => OPERATOR_TOKEN);
    const ctx = createMockIntegrationContext({ id: "openconditions", secrets: { get } });
    await expect(setup(ctx)).resolves.toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    expect(ctx.registered.roadConditions).toHaveLength(0);
    expect(ctx.registered.dataSourceLists).toEqual([]);
  });

  test("reads the ingest service the registry resolved, with the operator token", async () => {
    const http = fakeHttpClient({ "/sources": sourcesAnswer });
    const ctx = createMockIntegrationContext({
      id: "openconditions",
      http,
      requiredServices: { "openconditions-ingest": INGEST_URL },
      secrets: { get: async (key) => (key === "operatorToken" ? OPERATOR_TOKEN : null) },
    });
    await setup(ctx);
    expect(nth(http.calls, 0).url).toBe(`${INGEST_URL}/sources`);
    expect(nth(http.calls, 0).options?.headers).toEqual({
      Authorization: `Bearer ${OPERATOR_TOKEN}`,
    });
    expect(ctx.registered.roadConditions.map((p) => p.id)).toEqual([
      "road-conditions-openconditions",
    ]);
  });

  test("reads in public scope without an operator token", async () => {
    const http = fakeHttpClient({ "/sources": sourcesAnswer });
    const ctx = createMockIntegrationContext({
      id: "openconditions",
      http,
      requiredServices: { "openconditions-ingest": INGEST_URL },
    });
    await setup(ctx);
    expect(nth(http.calls, 0).url).toBe(`${INGEST_URL}/sources`);
    expect(nth(http.calls, 0).options?.headers).toEqual({});
  });
});

describe("createOpenConditionsClient", () => {
  test("no resolved service, no client", () => {
    expect(createOpenConditionsClient(null, "s3cret", fakeHttpClient())).toBeNull();
    expect(createOpenConditionsClient({ url: "   " }, null, fakeHttpClient())).toBeNull();
  });

  test("the client sends the operator token as a bearer header", async () => {
    const http = fakeHttpClient({ "/situations": { records: [], next: null } });
    const client = createOpenConditionsClient(SERVICE, " s3cret ", http);
    assert.exists(client);
    expect(client.baseUrl).toBe("http://oc.test:4100");
    await client.get("/situations", { bbox: "1,2,3,4", limit: 10, kind: undefined });
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.url).toBe("http://oc.test:4100/situations");
    expect(http.calls[0]?.options).toMatchObject({
      params: { bbox: "1,2,3,4", limit: 10 },
      headers: { Authorization: "Bearer s3cret" },
    });
  });

  test("the client sends no Authorization header without a token", async () => {
    const http = fakeHttpClient({ "/feeds/status": {} });
    const client = createOpenConditionsClient(SERVICE, "", http);
    assert.exists(client);
    await client.get("/feeds/status");
    const [call] = http.calls;
    assert.isDefined(call);
    const headers = (call.options?.headers ?? {}) as Record<string, string>;
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain("authorization");
  });

  test("the client passes its timeout and response cap and never asks for a shared cache", async () => {
    const http = fakeHttpClient({ "/segments/conditions.json": {} });
    const client = createOpenConditionsClient(SERVICE, null, http);
    assert.exists(client);
    await client.get("/segments/conditions.json", undefined, {
      timeoutMs: 2000,
      maxResponseBytes: 1024,
    });
    const [call] = http.calls;
    assert.isDefined(call);
    expect(call.options).toMatchObject({ timeoutMs: 2000, maxResponseBytes: 1024 });
    expect(call.options?.cache).toBeUndefined();
  });

  test("an optional read is null on 404 and fails on any other error status", async () => {
    const http = fakeHttpClient((req) =>
      req.url.endsWith("/features/missing")
        ? { status: 404, headers: {}, body: { error: "no such feature" } }
        : req.url.endsWith("/features/broken")
          ? { status: 500, headers: {}, body: { error: "boom" } }
          : { status: 200, headers: {}, body: { record: { id: "x" } } },
    );
    const client = createOpenConditionsClient(SERVICE, "s3cret", http);
    assert.exists(client);

    expect(await client.getOptional("/features/missing")).toBeNull();
    await expect(client.getOptional("/features/broken")).rejects.toThrow(/500/);
    expect(await client.getOptional("/features/x", { expand: "latest" })).toEqual({
      record: { id: "x" },
    });
    const third = http.calls[2];
    assert.isDefined(third);
    expect(third.options).toMatchObject({
      params: { expand: "latest" },
      headers: { Authorization: "Bearer s3cret" },
      contentTypes: ["application/json"],
    });
    expect(third.options?.cache).toBeUndefined();
  });
});
