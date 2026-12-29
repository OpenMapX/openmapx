import { readFileSync } from "node:fs";
import type { HttpClient } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  installHostCapabilities,
} from "@openmapx/integration-framework/testing";
import { describe, expect, it, vi } from "vitest";
import { MemoryUpstreamRuntime } from "../../overlay-air-quality/test-helpers";
import { createSiriClient } from "../client";
import { SOURCE_ID } from "../match";

const xml = readFileSync(new URL("./fixtures/rhein-ruhr-re1.siri.xml", import.meta.url), "utf8");
function fixture() {
  const now = () => Date.parse("2026-11-06T21:19:00Z");
  const runtime = new MemoryUpstreamRuntime(now);
  const ctx = createMockIntegrationContext();
  let disabled = false;
  installHostCapabilities(ctx, { upstreamRuntime: runtime });
  ctx.getDisallowedSourceIds = async () => new Set(disabled ? [SOURCE_ID] : []);
  const fetch = vi.fn<HttpClient["getStream"]>(async () => ({
    status: 200,
    headers: { etag: '"v1"' },
    stream: new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(xml));
        c.close();
      },
    }),
  }));
  ctx.http.getStream = fetch;
  return {
    ctx,
    runtime,
    fetch,
    now,
    disable: () => {
      disabled = true;
    },
  };
}
describe("shared SIRI feed acquisition", () => {
  it("publishes compact buckets before the manifest and serves a cached train without another fetch", async () => {
    const f = fixture();
    const client = createSiriClient(f.ctx, f.now);
    await client.refresh();
    expect((await client.get("2026-11-06", "26839"))?.records[0]?.calls).toHaveLength(27);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    const values = [...f.runtime.values.values()].map((v) => JSON.stringify(v.value));
    expect(values.some((v) => v.includes("<Siri"))).toBe(false);
    expect(f.runtime.leases.size).toBe(0);
  });
  it("denies acquisition without shared runtime or quota", async () => {
    const f = fixture();
    f.runtime.quotaDecision = { allowed: false, remaining: {}, retryAt: null };
    await createSiriClient(f.ctx, f.now).refresh();
    expect(f.fetch).not.toHaveBeenCalled();
    installHostCapabilities(f.ctx, { upstreamRuntime: undefined });
    await createSiriClient(f.ctx, f.now).refresh();
    expect(f.fetch).not.toHaveBeenCalled();
  });
  it("never serves cached evidence after the source was disabled", async () => {
    const f = fixture();
    const client = createSiriClient(f.ctx, f.now);
    await client.refresh();
    f.disable();
    expect(await client.get("2026-11-06", "26839")).toBeUndefined();
    await client.refresh();
    expect(f.fetch).toHaveBeenCalledTimes(1);
  });
  it("releases the lease after malformed XML and does not publish a manifest", async () => {
    const f = fixture();
    f.fetch.mockResolvedValue({
      status: 200,
      headers: {},
      stream: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode("<bad>"));
          c.close();
        },
      }),
    });
    await expect(createSiriClient(f.ctx, f.now).refresh()).rejects.toThrow();
    expect(f.runtime.leases.size).toBe(0);
    expect(f.runtime.values.size).toBe(0);
  });
  it("coalesces concurrent callers using the shared lease", async () => {
    const f = fixture();
    await Promise.all([
      createSiriClient(f.ctx, f.now).refresh(),
      createSiriClient(f.ctx, f.now).refresh(),
    ]);
    expect(f.fetch).toHaveBeenCalledTimes(1);
  });
});

it("uses conditional requests and renews compact buckets on 304 without freshening source time", async () => {
  const f = fixture();
  let at = f.now();
  const now = () => at;
  // Runtime and client must share the same advancing clock.
  const runtime = new MemoryUpstreamRuntime(now);
  Object.assign(f.ctx, { upstreamRuntime: runtime });
  const client = createSiriClient(f.ctx, now);
  await client.refresh();
  at += 301_000;
  f.fetch.mockResolvedValue({
    status: 304,
    headers: {},
    stream: new ReadableStream({
      start(c) {
        c.close();
      },
    }),
  });
  await client.refresh();
  expect(f.fetch).toHaveBeenCalledTimes(2);
  expect(f.fetch.mock.calls[1]?.[1]?.headers).toMatchObject({ "If-None-Match": '"v1"' });
  expect((await client.get("2026-11-06", "26839"))?.records[0]?.recordedAt).toBe(
    "2026-11-06T18:30:58.165Z",
  );
});
it("does not publish data if policy changes while acquiring the feed", async () => {
  const f = fixture();
  const original = f.fetch.getMockImplementation();
  if (!original) throw new Error("Missing fixture fetch");
  f.fetch.mockImplementation(async (...args) => {
    const result = await original(...args);
    f.disable();
    return result;
  });
  await createSiriClient(f.ctx, f.now).refresh();
  expect(f.runtime.values.size).toBe(0);
  expect(f.runtime.leases.size).toBe(0);
});

describe("bounded concurrent bucket publication", () => {
  it("bounds write concurrency to 16 and publishes all 64 buckets before the manifest", async () => {
    const f = fixture();
    let inFlight = 0;
    let peakInFlight = 0;
    let manifestWrittenAtBuckets = -1;
    let bucketWrites = 0;
    const origWrite = f.runtime.write.bind(f.runtime);
    f.runtime.write = async (k, v, ttl) => {
      inFlight += 1;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 2));
      if (k.endsWith(":manifest")) manifestWrittenAtBuckets = bucketWrites;
      else bucketWrites += 1;
      await origWrite(k, v, ttl);
      inFlight -= 1;
    };

    const client = createSiriClient(f.ctx, f.now);
    await client.refresh();
    expect(bucketWrites).toBe(64);
    expect(manifestWrittenAtBuckets).toBe(64);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(16);
    expect(f.runtime.leases.size).toBe(0);
  });

  it("stops scheduling buckets, skips manifest, and releases lease if a bucket write fails", async () => {
    const f = fixture();
    let writes = 0;
    const origWrite = f.runtime.write.bind(f.runtime);
    f.runtime.write = async (k, v, ttl) => {
      const call = ++writes;
      await new Promise((r) => setTimeout(r, 1));
      if (call === 5) throw new Error("Simulated store failure");
      await origWrite(k, v, ttl);
    };

    const client = createSiriClient(f.ctx, f.now);
    await expect(client.refresh()).rejects.toThrow("Simulated store failure");
    expect(f.runtime.values.has("delfi-siri:rhein-ruhr:manifest")).toBe(false);
    expect(writes).toBeLessThan(64);
    expect(f.runtime.leases.size).toBe(0);
  });

  it("stops bucket writes and skips manifest when source policy disables mid-publication", async () => {
    const f = fixture();
    let writes = 0;
    const origWrite = f.runtime.write.bind(f.runtime);
    f.runtime.write = async (k, v, ttl) => {
      writes += 1;
      if (writes === 4) f.disable();
      await new Promise((r) => setTimeout(r, 1));
      await origWrite(k, v, ttl);
    };

    const client = createSiriClient(f.ctx, f.now);
    await client.refresh();
    expect(f.runtime.values.has("delfi-siri:rhein-ruhr:manifest")).toBe(false);
    expect(writes).toBeLessThan(64);
    expect(f.runtime.leases.size).toBe(0);
  });

  it("drains in-flight bucket writes before releasing the lease when a policy check rejects", async () => {
    const f = fixture();
    let policyChecks = 0;
    let unblockWrite: (() => void) | undefined;
    let writeBlocked = false;
    let writesStarted = 0;
    let writesAfterLeaseRelease = 0;
    let leaseReleased = false;

    const origReleaseLease = f.runtime.releaseLease.bind(f.runtime);
    f.runtime.releaseLease = async (leaseKey, token) => {
      leaseReleased = true;
      await origReleaseLease(leaseKey, token);
    };

    const origWrite = f.runtime.write.bind(f.runtime);
    f.runtime.write = async (k, v, ttl) => {
      if (leaseReleased) writesAfterLeaseRelease += 1;
      writesStarted += 1;
      if (!writeBlocked) {
        writeBlocked = true;
        await new Promise<void>((resolve) => {
          unblockWrite = resolve;
        });
      }
      await origWrite(k, v, ttl);
    };

    f.ctx.getDisallowedSourceIds = async () => {
      policyChecks += 1;
      // Reject once bucket workers have started and one write is blocked.
      if (policyChecks === 5) throw new Error("Policy lookup failed");
      return new Set();
    };

    const client = createSiriClient(f.ctx, f.now);
    let settled = false;
    const refreshPromise = client.refresh().then(
      () => {
        settled = true;
      },
      (err) => {
        settled = true;
        throw err;
      },
    );

    // Wait a few ticks for workers to run into the blocked write and the rejected policy check.
    await new Promise((r) => setTimeout(r, 20));
    expect(writeBlocked).toBe(true);
    expect(settled).toBe(false);
    expect(leaseReleased).toBe(false);
    expect(f.runtime.leases.size).toBe(1);

    unblockWrite?.();
    await expect(refreshPromise).rejects.toThrow("Policy lookup failed");
    expect(leaseReleased).toBe(true);
    expect(f.runtime.leases.size).toBe(0);
    expect(writesAfterLeaseRelease).toBe(0);
    expect(writesStarted).toBeLessThan(64);
    expect(f.runtime.values.has("delfi-siri:rhein-ruhr:manifest")).toBe(false);
  });
});
