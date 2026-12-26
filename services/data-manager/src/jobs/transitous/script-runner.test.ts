import {
  mintTransitousCapability,
  TRANSITOUS_RUNNER_PROTOCOL_VERSION,
  type TransitousRunnerRequest,
  verifyTransitousCapability,
} from "@openmapx/core/transitous-runner";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DataExecutionContext } from "../execution/runtime.js";
import {
  cancelAndSettleRetainedTransitousScripts,
  createTransitousScriptRunner,
  TransitousScriptError,
} from "./script-runner.js";

const KEY = Buffer.alloc(32, 9);
const NOW = 1_760_000_000_000;

function stubFetch(
  respond: (request: { url: string; body: Record<string, unknown> }) => {
    status?: number;
    payload: unknown;
  },
) {
  const calls: Array<{ url: string; body: Record<string, unknown>; headers: HeadersInit }> = [];
  const impl = (async (input: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ url: String(input), body, headers: init.headers ?? {} });
    const { status = 200, payload } = respond({ url: String(input), body });
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const okResult = {
  version: 1,
  ok: true,
  exitCode: 0,
  output: "",
  truncated: false,
  durationMs: 12,
};

describe("Transitous script runner client", () => {
  it("sends a typed script with a freshly minted capability", async () => {
    const { impl, calls } = stubFetch(() => ({ payload: okResult }));
    const run = createTransitousScriptRunner({
      baseUrl: "http://transitous-runner:4400",
      capabilityKey: KEY,
      fetchImpl: impl,
      now: () => NOW,
    });

    await run({ script: "generate-attribution" });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://transitous-runner:4400/v1/run");
    expect(calls[0]?.body.run).toEqual({ script: "generate-attribution" });
    const capability = String(calls[0]?.body.capability);
    expect(
      verifyTransitousCapability(KEY, capability, { script: "generate-attribution" }, NOW).ok,
    ).toBe(true);
    expect(
      verifyTransitousCapability(
        KEY,
        capability,
        { script: "generate-attribution" },
        NOW + 60 * 60_000,
      ).ok,
    ).toBe(false);
  });

  it("mints a distinct capability per run so none can be replayed", async () => {
    const { impl, calls } = stubFetch(() => ({ payload: okResult }));
    const run = createTransitousScriptRunner({
      baseUrl: "http://transitous-runner:4400",
      capabilityKey: KEY,
      fetchImpl: impl,
      now: () => NOW,
    });

    await run({ script: "garbage-collect" });
    await run({ script: "garbage-collect" });

    expect(calls[0]?.body.capability).not.toBe(calls[1]?.body.capability);
  });

  it("raises the script's own output so failure parsing still works", async () => {
    const { impl } = stubFetch(() => ({
      payload: {
        ...okResult,
        ok: false,
        exitCode: 1,
        output: "Error: Could not fetch de-delfi: HTTP 500",
      },
    }));
    const run = createTransitousScriptRunner({
      baseUrl: "http://transitous-runner:4400",
      capabilityKey: KEY,
      fetchImpl: impl,
      now: () => NOW,
    });

    await expect(run({ script: "fetch", feedPath: "feeds/de.json" })).rejects.toThrow(
      /Could not fetch de-delfi/,
    );
  });

  it("marks a failure whose output the runner cut off", async () => {
    const { impl } = stubFetch(() => ({
      payload: {
        ...okResult,
        ok: false,
        exitCode: 1,
        truncated: true,
        output: "Error: Could not fetch de-delfi: HTTP 500",
      },
    }));
    const run = createTransitousScriptRunner({
      baseUrl: "http://transitous-runner:4400",
      capabilityKey: KEY,
      fetchImpl: impl,
      now: () => NOW,
    });

    await expect(run({ script: "fetch", feedPath: "feeds/de.json" })).rejects.toMatchObject({
      truncated: true,
    });
  });

  it("scrubs credentials out of the surfaced output", async () => {
    const { impl } = stubFetch(() => ({
      payload: {
        ...okResult,
        ok: false,
        exitCode: 1,
        output: "Error: Could not fetch de-delfi: https://example.test/gtfs?api_key=zzz-fixture",
      },
    }));
    const run = createTransitousScriptRunner({
      baseUrl: "http://transitous-runner:4400",
      capabilityKey: KEY,
      fetchImpl: impl,
      now: () => NOW,
    });

    const error = await run({ script: "fetch", feedPath: "feeds/de.json" }).then(
      () => new Error("expected a rejection"),
      (thrown: Error) => thrown,
    );
    expect(error.message).not.toContain("zzz-fixture");
    // The parse anchor survives scrubbing.
    expect(error.message).toContain("Could not fetch de-delfi");
  });

  it("never echoes the capability when the runner rejects it", async () => {
    const { impl, calls } = stubFetch(() => ({
      status: 401,
      payload: { ok: false, error: "authorization" },
    }));
    const run = createTransitousScriptRunner({
      baseUrl: "http://transitous-runner:4400",
      capabilityKey: KEY,
      fetchImpl: impl,
      now: () => NOW,
    });

    const error = await run({ script: "garbage-collect" }).then(
      () => new Error("expected a rejection"),
      (thrown: Error) => thrown,
    );
    expect(error).toBeInstanceOf(TransitousScriptError);
    expect(error.message).not.toContain(String(calls[0]?.body.capability));
  });

  it("rejects a response that does not match the result contract", async () => {
    const { impl } = stubFetch(() => ({ payload: { version: 1, ok: true } }));
    const run = createTransitousScriptRunner({
      baseUrl: "http://transitous-runner:4400",
      capabilityKey: KEY,
      fetchImpl: impl,
      now: () => NOW,
    });
    await expect(run({ script: "garbage-collect" })).rejects.toThrow(/unexpected response/i);
  });

  it("fails closed when the runner is not configured", async () => {
    const run = createTransitousScriptRunner({
      baseUrl: "",
      capabilityKey: KEY,
      fetchImpl: (() => {
        throw new Error("must not be called");
      }) as unknown as typeof fetch,
      now: () => NOW,
    });
    await expect(run({ script: "garbage-collect" })).rejects.toThrow(/not configured/i);
  });
});

describe("scripts a dead worker left on the runner", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const MINUTE = 60_000;
  const unknown = () => Response.json({ ok: false, error: "unknown" }, { status: 404 });

  it.each([
    { name: "that may still start", age: 4, reply: unknown, ended: false },
    { name: "a slow clock may still accept", age: 5.5, reply: unknown, ended: false },
    { name: "the runner does not know any more", age: 6.5, reply: unknown, ended: true },
    {
      name: "another server answers for",
      age: 6.5,
      reply: () => Response.json({ error: "Not Found" }, { status: 404 }),
      ended: false,
    },
    {
      name: "whose runner never answers",
      age: 24 * 60,
      reply: () => {
        throw new TypeError("fetch failed");
      },
      ended: false,
    },
    {
      name: "last looked up before its token expired",
      age: 6 - 1 / 60,
      reply: (url: string) => {
        // The answer to the lookup arrives after the token expired.
        if (url.endsWith("/inspect")) vi.setSystemTime(Date.now() + 2000);
        return unknown();
      },
      ended: false,
    },
    {
      name: "unknown before its token expired and unreachable since",
      age: 6 - 1 / 60,
      reply: (url: string) => {
        if (url.endsWith("/inspect")) throw new TypeError("fetch failed");
        vi.setSystemTime(Date.now() + 2000);
        return unknown();
      },
      ended: false,
    },
  ])("settles a run $name: $ended", async ({ age, reply, ended }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubEnv("TRANSITOUS_RUNNER_URL", "http://runner.test");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => reply(url)),
    );
    const run = { script: "garbage-collect" } as const;
    const request: TransitousRunnerRequest = {
      version: TRANSITOUS_RUNNER_PROTOCOL_VERSION,
      capability: mintTransitousCapability(KEY, { now: Date.now() - age * MINUTE, run }),
      run,
    };
    const completeRunnerAttempt = vi.fn();
    const context = {
      authority: {},
      store: { controlJournal: { pendingRunnerAttempts: () => [request], completeRunnerAttempt } },
    } as unknown as DataExecutionContext;
    expect(await cancelAndSettleRetainedTransitousScripts(context)).toBe(
      ended ? "settled" : "pending",
    );
    if (ended)
      expect(completeRunnerAttempt).toHaveBeenCalledExactlyOnceWith(
        context.authority,
        request,
        expect.objectContaining({ ok: false }),
      );
    else expect(completeRunnerAttempt).not.toHaveBeenCalled();
  });
});
