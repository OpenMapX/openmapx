import { describe, expect, it } from "vitest";
import {
  authorizeOpsResources,
  OPS_KIND_POLICIES,
  OPS_OPERATION_KINDS,
  type OpsOperation,
  type OpsResourcePolicy,
  parseBoundedOpsResult,
  parseOpsEventBatch,
  parseOpsJobStatus,
  parseOpsJobStatusForKind,
  parseOpsResult,
} from "./contract";

const requiredKinds = [
  "docker.status",
  "stack.status",
  "services.inspect",
  "services.stats",
  "configuration.sources.inspect",
  "service.logs",
  "service.logs.follow",
  "release.resolve",
  "release.inspect",
  "release.status",
  "backup.list",
  "backup.export.open",
  "system.diagnostics",
  "system.inspect",
  "host.storage.inspect",
  "postgis.capacity.inspect",
] as const;

describe("reviewed ops foundation contract", () => {
  it("covers every discovered API authority effect with an owner and execution budget", () => {
    for (const kind of requiredKinds) expect(OPS_OPERATION_KINDS).toContain(kind);
    expect(Object.keys(OPS_KIND_POLICIES).sort()).toEqual([...OPS_OPERATION_KINDS].sort());
    for (const [kind, policy] of Object.entries(OPS_KIND_POLICIES)) {
      expect(policy.role === "api" || policy.role === "data-manager").toBe(true);
      expect(policy.execution === "sync" || policy.execution === "async").toBe(true);
      expect(policy.timeoutMs).toBeGreaterThan(0);
      expect(policy.timeoutMs, kind).toBeLessThanOrEqual(30 * 60_000);
      expect(policy.maxResultBytes).toBeGreaterThan(0);
      expect(policy.maxResultBytes).toBeLessThanOrEqual(1024 * 1024);
    }
    expect(OPS_KIND_POLICIES["release.status"]).toMatchObject({
      role: "api",
      execution: "sync",
      timeoutMs: 15_000,
      maxResultBytes: 256 * 1024,
    });
    // Kind maxima hold a full store of backups and are never lowered.
    expect(OPS_KIND_POLICIES["backup.list"]).toMatchObject({
      execution: "sync",
      maxResultBytes: 1024 * 1024,
    });
    expect(OPS_KIND_POLICIES["system.diagnostics"]).toMatchObject({
      execution: "async",
      maxResultBytes: 1024 * 1024,
    });
    // Opening a stream answers at once; the bytes travel on the stream route.
    expect(OPS_KIND_POLICIES["backup.export.open"]).toMatchObject({
      role: "api",
      execution: "sync",
      timeoutMs: 30_000,
      maxResultBytes: 64 * 1024,
    });
    for (const kind of ["service.logs.follow", "release.resolve", "system.diagnostics"] as const) {
      expect(OPS_KIND_POLICIES[kind].execution).toBe("async");
    }
  });

  it("reviews services.stats as a bounded synchronous API read", () => {
    expect(OPS_OPERATION_KINDS).toContain("services.stats");
    expect(OPS_KIND_POLICIES["services.stats"]).toMatchObject({
      role: "api",
      execution: "sync",
      timeoutMs: 20_000,
      maxResultBytes: 64 * 1024,
    });
    const longest = {
      host: { cpus: 512, memoryBytes: Number.MAX_SAFE_INTEGER, dockerVersion: "x".repeat(64) },
      services: Array.from({ length: 256 }, (_, index) => ({
        serviceId: `service-${String(index).padStart(3, "0")}-${"a".repeat(36)}`,
        cpuPercent: 12_345.678_901_234,
        memoryBytes: Number.MAX_SAFE_INTEGER,
        memoryLimitBytes: Number.MAX_SAFE_INTEGER,
      })),
    };
    expect(parseBoundedOpsResult("services.stats", longest)).toEqual(longest);
  });

  it("strictly validates the exact result schema for the requested kind", () => {
    expect(parseOpsResult("docker.status", { reachable: true, version: "29.0.0" })).toEqual({
      reachable: true,
      version: "29.0.0",
    });
    expect(() => parseOpsResult("docker.status", { output: "raw", secret: "x" })).toThrow();
    expect(parseOpsResult("service.logs.follow", { lines: 1, truncated: false })).toEqual({
      lines: 1,
      truncated: false,
    });
    expect(() =>
      parseOpsResult("service.logs.follow", { lines: 1, truncated: false, output: "raw" }),
    ).toThrow();
    const bounded = { lines: ["é"], truncated: false };
    const exactBytes = Buffer.byteLength(JSON.stringify(bounded), "utf8");
    expect(parseBoundedOpsResult("service.logs", bounded, exactBytes)).toEqual(bounded);
    expect(() => parseBoundedOpsResult("service.logs", bounded, exactBytes - 1)).toThrow();
  });

  it("defines bounded typed async status and event batches", () => {
    expect(
      parseOpsJobStatus({
        version: 1,
        admittedAt: 100,
        deadlineAt: 1000,
        fingerprint: "a".repeat(64),
        operationId: "job1_0123456789abcdef",
        operationKey: "opk1_0123456789abcdef",
        kind: "service.logs.follow",
        resourceId: "motis",
        state: "running",
        submittedAt: "2026-08-23T18:00:00.000Z",
        updatedAt: "2026-08-23T18:00:01.000Z",
      }),
    ).toMatchObject({ state: "running", kind: "service.logs.follow" });
    expect(
      parseOpsEventBatch({
        version: 1,
        operationId: "job1_0123456789abcdef",
        nextCursor: 2,
        terminal: false,
        truncated: false,
        events: [
          { cursor: 1, type: "state", state: "running" },
          { cursor: 2, type: "log", stream: "stdout", message: "pulling" },
        ],
      }),
    ).toMatchObject({ nextCursor: 2, terminal: false });
    expect(() =>
      parseOpsEventBatch({
        version: 1,
        operationId: "job1_0123456789abcdef",
        nextCursor: 1,
        terminal: false,
        truncated: false,
        events: [{ cursor: 1, type: "log", stream: "stdout", message: "x".repeat(4097) }],
      }),
    ).toThrow();
    expect(() =>
      parseOpsEventBatch({
        version: 1,
        operationId: "job1_0123456789abcdef",
        nextCursor: 1,
        terminal: false,
        truncated: false,
        events: [{ cursor: 1, type: "log", stream: "stdout", message: "😀".repeat(1_025) }],
      }),
    ).toThrow();
    expect(() =>
      parseOpsEventBatch({
        version: 1,
        operationId: "job1_0123456789abcdef",
        nextCursor: 0,
        terminal: false,
        events: [],
      }),
    ).toThrow();
    expect(() =>
      parseOpsJobStatusForKind("service.logs.follow", {
        version: 1,
        admittedAt: 100,
        deadlineAt: 1000,
        fingerprint: "a".repeat(64),
        operationId: "job1_0123456789abcdef",
        operationKey: "opk1_0123456789abcdef",
        kind: "service.logs.follow",
        resourceId: "motis",
        state: "succeeded",
        submittedAt: "2026-08-23T18:00:00.000Z",
        updatedAt: "2026-08-23T18:00:01.000Z",
        result: { changed: true },
      }),
    ).toThrow();
    expect(() =>
      parseOpsJobStatus({
        version: 1,
        admittedAt: 100,
        deadlineAt: 1000,
        fingerprint: "a".repeat(64),
        operationId: "job1_0123456789abcdef",
        operationKey: "opk1_0123456789abcdef",
        kind: "service.logs.follow",
        resourceId: "motis",
        state: "running",
        submittedAt: "2026-08-23T18:00:00.000Z",
        updatedAt: "2026-08-23T18:00:01.000Z",
        errorClass: "runtime",
      }),
    ).toThrow();
    expect(() =>
      parseOpsJobStatus({
        version: 1,
        admittedAt: 100,
        deadlineAt: 1000,
        fingerprint: "a".repeat(64),
        operationId: "job1_0123456789abcdef",
        operationKey: "opk1_0123456789abcdef",
        kind: "service.logs.follow",
        resourceId: "motis",
        state: "failed",
        submittedAt: "2026-08-23T18:00:00.000Z",
        updatedAt: "2026-08-23T18:00:01.000Z",
      }),
    ).toThrow();
  });

  it("uses operation-specific resource predicates and fails closed by default", async () => {
    await expect(authorizeOpsResources({ kind: "docker.status" })).resolves.toBe(false);
    await expect(
      authorizeOpsResources({ kind: "docker.status" }, { allowGlobal: () => true }),
    ).resolves.toBe(true);
    const operation: OpsOperation = { kind: "service.logs", tail: 1, serviceId: "motis" };
    await expect(authorizeOpsResources(operation)).resolves.toBe(false);
    const policy: OpsResourcePolicy = {
      allowService: (kind, serviceId) => kind === "service.logs" && serviceId === "motis",
    };
    await expect(authorizeOpsResources(operation, policy)).resolves.toBe(true);
    await expect(
      authorizeOpsResources({ kind: "service.logs", tail: 1, serviceId: "ops-agent" }, policy),
    ).resolves.toBe(false);
  });
});
