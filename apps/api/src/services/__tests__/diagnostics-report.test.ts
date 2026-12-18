import type { ReportInput } from "@openmapx/core/diagnostics";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobContext } from "../job-runner";

const queries = vi.hoisted(() => ({
  calls: [] as Array<{ query: string; params: unknown[] }>,
  rows: [] as unknown[][],
  objects: [] as Record<string, unknown>[],
}));
vi.mock("../../db", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  return {
    db: drizzle({
      options: { parsers: {}, serializers: {} },
      unsafe(query: string, params: unknown[]) {
        queries.calls.push({ query, params });
        // Selects read `.values()`; raw `execute` awaits the object rows.
        return Object.assign(Promise.resolve(queries.objects), {
          values: async () => queries.rows,
        });
      },
    } as never),
  };
});
vi.mock("../../safe-mode", () => ({ isSafeModeActive: () => false }));
vi.mock("../../utils/email", () => ({ mailConfigured: async () => false }));
vi.mock("../update-summary", () => ({
  readUpdateSummary: async () => ({ lastCheck: null, lastUpdate: null }),
}));
vi.mock("../backup-status", () => ({
  readBackupSummary: async () => ({ unavailable: "offline" }),
}));
vi.mock("../storage-status", () => ({
  readStorageStatus: async () => ({ unavailable: "offline" }),
}));
vi.mock("../attention", () => ({ listAttention: async () => [] }));
const inspection = vi.hoisted(() => ({ read: vi.fn(), registry: vi.fn() }));
vi.mock("../host-services", () => ({
  readServicesInspect: async () => {
    try {
      return { ok: true, result: await inspection.read(null, { kind: "services.inspect" }) };
    } catch {
      return { ok: false };
    }
  },
}));
vi.mock("../service-registry", () => ({
  getServiceRegistry: () => ({ list: inspection.registry }),
}));
const installed = vi.hoisted(() => ({
  list: vi.fn(async () => [] as unknown[]),
  states: vi.fn(async () => new Map()),
}));
vi.mock("../extension-store", () => ({ listInstalledExtensions: installed.list }));
vi.mock("../extension-admin-state", () => ({ installedExtensionStates: installed.states }));

import {
  collectDiagnosticsReport,
  type DiagnosticsSources,
  storedReportBytes,
} from "../diagnostics-report";

const ctx: JobContext = {
  jobId: "job-1",
  payload: { report: true },
  signal: new AbortController().signal,
  log: vi.fn(),
  checkpoint: vi.fn(),
  setProgress: vi.fn(),
};
const check = { id: "env.owner", status: "pass", message: "Configured" } as const;
function sources(): DiagnosticsSources {
  return {
    instance: async () => ({
      releaseId: null,
      version: null,
      selector: null,
      images: [],
      safeMode: false,
      domainConfigured: false,
      mailConfigured: false,
    }),
    host: async () => ({ unavailable: "not collected" }),
    services: async () => [
      {
        id: "valhalla",
        enabled: true,
        builtIn: true,
        state: "running",
        health: "unhealthy",
        restartCount: 0,
        startedAt: null,
        drift: null,
        cpuPercent: null,
        memoryBytes: null,
        memoryLimitBytes: null,
      },
    ],
    checks: async () => [check],
    storage: async () => ({ unavailable: "offline" }),
    attention: async () => [],
    jobs: async () => ({ failed: [] }),
    extensions: async () => [],
    update: async () => ({ lastCheck: null, lastUpdate: null }),
    backups: async () => ({ unavailable: "offline" }),
    apiLogs: async () => [],
  };
}
afterEach(() => {
  vi.useRealTimers();
  queries.calls.length = 0;
  queries.rows = [];
  queries.objects = [];
  vi.clearAllMocks();
});

describe("diagnostics collection", () => {
  it("keeps the services without statistics and marks the host unavailable when sampling fails", async () => {
    inspection.registry.mockReturnValue([
      { manifest: { id: "valhalla" }, enabled: true, isBuiltIn: false },
    ]);
    inspection.read.mockImplementation(async (_client, operation) => {
      if (operation.kind === "services.stats") throw new Error("agent 10.0.0.5 unavailable");
      return { services: [{ serviceId: "valhalla", state: "running" }] };
    });
    const { services: _services, host: _host, ...other } = sources();
    const report = await collectDiagnosticsReport(ctx, other);
    expect(report.host).toHaveProperty("unavailable");
    expect(report.services).toMatchObject([
      { id: "valhalla", state: "running", cpuPercent: null, memoryBytes: null },
    ]);
  });

  it("marks the services unavailable when the shared inspection fails", async () => {
    inspection.registry.mockReturnValue([
      { manifest: { id: "valhalla" }, enabled: true, isBuiltIn: false },
    ]);
    inspection.read.mockRejectedValue(new Error("agent 10.0.0.5 unavailable"));
    const { services: _services, ...other } = sources();
    const report = await collectDiagnosticsReport(ctx, other);
    expect(report.services).toEqual({ unavailable: "host status unavailable" });
    expect(JSON.stringify(report)).not.toContain("10.0.0.5");
  });
  it("degrades rejected and timed out sections without exposing error text", async () => {
    vi.useFakeTimers();
    const pending = collectDiagnosticsReport(ctx, {
      ...sources(),
      storage: async () => {
        throw new Error("10.0.0.5 token=abc");
      },
      backups: () => new Promise(() => {}),
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const report = await pending;
    expect(report.storage).toEqual({ unavailable: "Error" });
    expect(report.backups).toEqual({ unavailable: "timed out" });
    expect(JSON.stringify(report)).not.toContain("10.0.0.5");
  });

  it("gives checks five minutes while other sections get thirty seconds", async () => {
    vi.useFakeTimers();
    const pending = collectDiagnosticsReport(ctx, {
      ...sources(),
      checks: () => new Promise((resolve) => setTimeout(() => resolve([check]), 60_000)),
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await pending).checks).toEqual([check]);
  });

  it("times checks out at five minutes and aborts their acquisition signal", async () => {
    vi.useFakeTimers();
    let acquisition: AbortSignal | undefined;
    const pending = collectDiagnosticsReport(ctx, {
      ...sources(),
      checks: (signal) => {
        acquisition = signal;
        return new Promise(() => {});
      },
    });
    await vi.advanceTimersByTimeAsync(300_000);
    expect((await pending).checks).toEqual({ unavailable: "timed out" });
    expect(acquisition?.aborted).toBe(true);
  });

  it("selects failed jobs from both sources by finish time, with a shared newest fifty limit", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
    queries.rows = [
      ["service.restart", "Failure", "2026-12-01T10:00:00Z", "2026-12-10T10:00:00Z", "unavailable"],
    ];
    const { jobs: _jobs, ...other } = sources();
    const report = await collectDiagnosticsReport(ctx, other);
    expect(report.jobs).toEqual({
      failed: [
        {
          type: "service.restart",
          error: "Failure",
          createdAt: "2026-12-01T10:00:00.000Z",
          finishedAt: "2026-12-10T10:00:00.000Z",
          observation: "unavailable",
        },
      ],
    });
    expect(queries.calls).toHaveLength(1);
    expect(queries.calls[0]?.query).toContain('"data_manager"."job"');
    expect(queries.calls[0]?.query).toContain('"admin_job"');
    expect(queries.calls[0]?.query).toContain("union all");
    expect(queries.calls[0]?.query).toContain("finished_at DESC");
    expect(queries.calls[0]?.params).toEqual([
      "failed",
      "2026-11-10T12:00:00.000Z",
      "failed",
      "2026-11-10T12:00:00.000Z",
      50,
    ]);
  });

  it("reads only the newest five hundred API warnings and errors from the last day, preserving log order", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
    queries.rows = [
      ["2026-12-10T11:00:00Z", "error", "api", "New failure"],
      ["2026-12-10T10:00:00Z", "warn", "api", "Older warning"],
    ];
    const { apiLogs: _api, ...other } = sources();
    const report = await collectDiagnosticsReport(ctx, other);
    expect(report.logs.api.map((entry) => entry.message)).toEqual(["Older warning", "New failure"]);
    expect(queries.calls[0]?.query).toContain(
      'order by "app_log"."created_at" desc, "app_log"."id" desc',
    );
    expect(queries.calls[0]?.params).toEqual([
      "2026-12-09T12:00:00.000Z",
      "warn",
      "error",
      "fatal",
      500,
    ]);
  });

  it("uses authoritative installed extension data and its disabled state without a self-call", async () => {
    installed.list.mockResolvedValueOnce([
      {
        id: "demo",
        installedVersion: "1.2.3",
        sourceTrust: "community",
        enabled: false,
        sourceUrl: "https://private.example.net",
      },
    ]);
    installed.states.mockResolvedValueOnce(new Map([["demo", { disabledReason: "admin" }]]));
    const { extensions: _extensions, ...other } = sources();
    const report = await collectDiagnosticsReport(ctx, other);
    expect(report.extensions).toEqual([
      {
        id: "demo",
        version: "1.2.3",
        sourceTrust: "community",
        enabled: false,
        disabledReason: "admin",
      },
    ]);
  });

  it("filters instance context and log contents through the shared builder", async () => {
    vi.stubEnv("DOMAIN", "private.example.net");
    vi.stubEnv("OPENMAPX_INSTANCE_DIR", "/home/operator/instance");
    try {
      const report = await collectDiagnosticsReport(ctx, {
        ...sources(),
        apiLogs: async () =>
          [
            {
              time: "2026-12-10T00:00:00Z",
              level: "error",
              source: "api",
              message: "private.example.net /home/operator/instance token=abc",
            },
          ] satisfies ReportInput["apiLogs"],
      });
      expect(JSON.stringify(report)).not.toMatch(/private\.example|operator|token=abc/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("measures the report in PostgreSQL's stored jsonb text form", async () => {
    queries.objects = [{ bytes: 4321 }];
    const report = await collectDiagnosticsReport(ctx, sources());
    await expect(storedReportBytes(report)).resolves.toBe(4321);
    const query = queries.calls.at(-1);
    expect(query?.query).toContain("octet_length((");
    expect(query?.query).toContain("::jsonb)::text)");
    expect(query?.params).toEqual([JSON.stringify(report)]);
  });
});
