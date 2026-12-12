import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it } from "vitest";
import type z from "zod/v4";
import type { UpdateSummary } from "../services/release-updates";
import {
  type backupSummarySchema,
  buildDiagnosticsReport,
  DIAGNOSTICS_REPORT_FORMAT,
  DIAGNOSTICS_REPORT_MAX_BYTES,
  type DiagnosticsBackupSummary,
  type DiagnosticsInstance,
  type DiagnosticsReport,
  type DiagnosticsService,
  type DiagnosticsUpdateSummary,
  diagnosticsReportSchema,
  REPORT_API_LOG_ENTRIES,
  REPORT_FAILED_JOBS,
  REPORT_SERVICE_LOG_LINES,
  type ReportInput,
  servicesNeedingLogs,
  trimDiagnosticsReport,
  type updateSummarySchema,
} from "./report";

const context = { domain: "maps.example.org", instanceDir: "/home/erika/openmapx" };
const at = "2026-11-25T09:00:00Z";

function instanceFixture(): DiagnosticsInstance {
  return {
    releaseId: "2026.11.2",
    version: "2026.11.2",
    selector: "stable",
    images: [
      {
        component: "api",
        image: `ghcr.io/openmapx/api@sha256:${"b".repeat(64)}`,
        running: true,
      },
    ],
    safeMode: false,
    domainConfigured: true,
    mailConfigured: false,
  };
}

function svc(id: string, state: string, health: string | null): DiagnosticsService {
  return {
    id,
    enabled: true,
    builtIn: true,
    state,
    health,
    restartCount: 0,
    startedAt: at,
    drift: null,
    cpuPercent: 1.5,
    memoryBytes: 1024,
    memoryLimitBytes: null,
  };
}

function input(): ReportInput {
  return {
    collectedBy: "api",
    generatedAt: "2026-11-25T10:00:00Z",
    context,
    instance: instanceFixture(),
    host: { cpus: 8, memoryBytes: 16 * 2 ** 30, dockerVersion: "29.1.0" },
    services: [svc("api", "running", "healthy"), svc("valhalla", "running", "unhealthy")],
    checks: [
      {
        id: "service.health:valhalla",
        service: "valhalla",
        status: "fail",
        message: "unhealthy, see /home/erika/openmapx/infra/docker",
      },
    ],
    storage: {
      measuredAt: at,
      filesystems: [
        {
          id: "data",
          totalBytes: 100,
          freeBytes: 50,
          totalInodes: null,
          freeInodes: null,
          sharedWith: ["state"],
          level: "ok",
        },
      ],
    },
    attention: [
      {
        key: "job-failed:application:service.restart",
        severity: "warning",
        source: "operations",
        title: "Restart of https://maps.example.org/x by erika@example.net failed",
        raisedAt: at,
        acknowledged: false,
      },
    ],
    jobs: {
      failed: [
        {
          type: "data.operation.run",
          error: "connect postgres://u:pw@db at 203.0.113.4",
          createdAt: at,
          finishedAt: at,
        },
      ],
    },
    extensions: [
      {
        id: "demo",
        version: "1.2.0",
        sourceTrust: "community",
        enabled: false,
        disabledReason: "admin",
      },
    ],
    update: {
      lastCheck: {
        at,
        outcome: "failed",
        selector: "stable",
        releaseId: null,
        lastSuccessAt: null,
        error: "registry ghcr.io refused token=abcdef0123 from 198.51.100.7",
      },
      lastUpdate: {
        updateId: "u1",
        fromRelease: "2026.11.1",
        toRelease: "2026.11.2",
        outcome: "committed",
        phase: "finished",
        at,
      },
    },
    backups: {
      lastSucceededAt: at,
      lastFailedAt: null,
      count: 3,
      totalBytes: 4096,
      newestInstanceBytes: 2048,
      schedule: "2026-11-26T03:00:00.000Z",
    },
    serviceLogs: { valhalla: ["route 48.137154,11.576124 failed"] },
    apiLogs: [
      {
        time: at,
        level: "error",
        source: "jobs",
        message: "lookup for erika@example.net failed",
      },
    ],
  };
}

describe("diagnostics report", () => {
  it("produces a document the schema accepts and nothing the schema does not name", () => {
    const report = buildDiagnosticsReport(input());
    expect(diagnosticsReportSchema.parse(report)).toEqual(report);
    expect(report.format).toBe(DIAGNOSTICS_REPORT_FORMAT);
    expect(report.formatVersion).toBe(1);
    expect(Object.keys(report).sort()).toEqual(
      [
        "attention",
        "backups",
        "checks",
        "collectedBy",
        "extensions",
        "format",
        "formatVersion",
        "generatedAt",
        "host",
        "instance",
        "jobs",
        "logs",
        "omitted",
        "services",
        "storage",
        "update",
      ].sort(),
    );
  });

  it("copies only the fields it names", () => {
    const withExtra = {
      ...input(),
      host: { cpus: 8, memoryBytes: 1, dockerVersion: "29", hostname: "erika-laptop" },
      attention: [
        {
          key: "storage-low:data",
          severity: "warning",
          source: "operations",
          title: "Low",
          raisedAt: at,
          acknowledged: true,
          detail: "secret detail",
        },
      ],
    } as unknown as ReportInput;
    const text = JSON.stringify(buildDiagnosticsReport(withExtra));
    expect(text).not.toContain("erika-laptop");
    expect(text).not.toContain("secret detail");
  });

  it("reads a document from a later release that adds fields", () => {
    const report = buildDiagnosticsReport(input());
    const later = {
      ...report,
      env: { DOMAIN: "maps.example.org" },
      host: { ...(report.host as object), kernel: "6.12" },
      services: (report.services as DiagnosticsService[]).map((entry) => ({ ...entry, pid: 1 })),
      storage: { unavailable: "agent timed out", since: at },
    };
    const parsed = diagnosticsReportSchema.parse(later);
    expect(parsed).not.toHaveProperty("env");
    expect(parsed.host).toEqual(report.host);
    expect(parsed.services).toEqual(report.services);
    expect(parsed.storage).toEqual({ unavailable: "agent timed out" });
  });

  it("refuses a document of another format or version", () => {
    const report = buildDiagnosticsReport(input());
    expect(() => diagnosticsReportSchema.parse({ ...report, formatVersion: 2 })).toThrow();
    expect(() => diagnosticsReportSchema.parse({ ...report, format: "other" })).toThrow();
  });

  it("filters every free text it copies", () => {
    const text = JSON.stringify(buildDiagnosticsReport(input()));
    for (const planted of [
      "maps.example.org",
      "erika@example.net",
      "pw@",
      "203.0.113.4",
      "198.51.100.7",
      "abcdef0123",
      "48.137154",
      "/home/erika",
    ]) {
      expect(text).not.toContain(planted);
    }
  });

  it("filters text fields of every section", () => {
    const planted = "erika@example.net";
    const report = buildDiagnosticsReport({
      ...input(),
      instance: { ...instanceFixture(), releaseId: planted, version: planted, selector: planted },
      host: { cpus: 1, memoryBytes: 1, dockerVersion: planted },
      services: [{ ...svc("api", planted, planted), drift: planted, startedAt: planted }],
      jobs: {
        failed: [
          { type: planted, error: null, createdAt: at, finishedAt: null, observation: planted },
        ],
      },
      extensions: [
        {
          id: "demo",
          version: planted,
          sourceTrust: "community",
          enabled: true,
          disabledReason: null,
        },
      ],
      update: {
        lastCheck: null,
        lastUpdate: {
          updateId: planted,
          fromRelease: planted,
          toRelease: planted,
          outcome: null,
          phase: planted,
          at,
        },
        lastCheckUnreadable: true,
      },
      apiLogs: [{ time: at, level: "warn", source: planted, message: "x" }],
      storage: { unavailable: `agent at ${planted} timed out` },
    });
    expect(JSON.stringify(report)).not.toContain(planted);
    expect(report.update).toMatchObject({ lastCheck: null, lastCheckUnreadable: true });
  });

  it("removes third-party links from free text and log lines", () => {
    const report = buildDiagnosticsReport({
      ...input(),
      serviceLogs: { valhalla: ["fetch https://tiles.thirdparty.net/styles/a failed"] },
      apiLogs: [
        { time: at, level: "error", source: "jobs", message: "see https://cdn.vendor.io/x" },
      ],
      jobs: {
        failed: [
          {
            type: "data.operation.run",
            error: "download https://feeds.vendor.io/gtfs.zip refused\nretry later",
            createdAt: at,
            finishedAt: at,
          },
        ],
      },
    });
    const text = JSON.stringify(report);
    for (const host of ["tiles.thirdparty.net", "cdn.vendor.io", "feeds.vendor.io"]) {
      expect(text).not.toContain(host);
    }
    expect(report.logs.services.valhalla).toEqual(["fetch [link removed] failed"]);
    expect((report.jobs as { failed: Array<{ error: string }> }).failed[0]?.error).toBe(
      "download [link removed] refused\nretry later",
    );
  });

  it("keeps ordinary dotted words when removing links", () => {
    const report = buildDiagnosticsReport({
      ...input(),
      serviceLogs: { valhalla: ["reading config.json for release 1.4.2"] },
    });
    expect(report.logs.services.valhalla).toEqual(["reading config.json for release 1.4.2"]);
  });

  it.each([
    ["extension-demo-unreachable:10.1.2.3", "extension-demo-unreachable:<ip>"],
    ["addr:10.1.2.3", "addr:<ip>"],
    ["dial tcp:192.168.1.10:8123", "dial tcp:<ip>:8123"],
    ["x:2001:db8::1", "x:<ip>"],
    ["addr:2001:db8::1", "addr:<ip>"],
    ["10.0.0.5:5432", "<ip>:5432"],
    ["release 1.4.2 config.json 10:00:00", "release 1.4.2 config.json 10:00:00"],
    ["addr:999.1.2.3", "addr:999.1.2.3"],
  ])("filters addresses and preserves ordinary text in keys and logs: %s", (value, expected) => {
    const report = buildDiagnosticsReport({
      ...input(),
      attention: [
        {
          key: value,
          severity: "warning",
          source: "extensions",
          title: value,
          raisedAt: at,
          acknowledged: false,
        },
      ],
      serviceLogs: { valhalla: [value] },
    });
    expect(report.attention).toMatchObject([{ key: expected, title: expected }]);
    expect(report.logs.services.valhalla).toEqual([expected]);
  });

  it("scrubs attention keys and image references", () => {
    const report = buildDiagnosticsReport({
      ...input(),
      attention: [
        {
          key: "extension-demo-unreachable:www.example.org",
          severity: "info",
          source: "extensions",
          title: "x",
          raisedAt: at,
          acknowledged: false,
        },
      ],
      instance: {
        ...instanceFixture(),
        images: [
          {
            component: "demo",
            image: `registry.maps.example.org/x@sha256:${"a".repeat(64)}`,
            running: true,
          },
        ],
      },
    });
    expect(JSON.stringify(report)).not.toContain("example.org");
    expect(report.instance).toMatchObject({
      images: [{ image: `<registry>/x@sha256:${"a".repeat(64)}` }],
    });
  });

  it("keeps private registry hosts and hosts in keys out of the report", () => {
    const digest = `sha256:${"c".repeat(64)}`;
    const report = buildDiagnosticsReport({
      ...input(),
      attention: [
        {
          key: "extension-demo-unreachable:tiles.vendor.com",
          severity: "warning",
          source: "extensions",
          title: "x",
          raisedAt: at,
          acknowledged: false,
        },
        {
          key: "job-failed:application:service.restart",
          severity: "warning",
          source: "operations",
          title: "x",
          raisedAt: at,
          acknowledged: false,
        },
      ],
      instance: {
        ...instanceFixture(),
        images: [
          {
            component: "demo",
            image: `registry.erika-home.de/demo/tiles@${digest}`,
            running: true,
          },
          { component: "nas", image: "nas.local:5000/tools/x:1.0", running: true },
          { component: "api", image: `GHCR.io/openmapx/api@${digest}`, running: true },
          { component: "postgres", image: "postgres:18", running: true },
        ],
      },
    });
    const text = JSON.stringify(report);
    for (const host of ["erika-home", "nas.local", "tiles.vendor.com"]) {
      expect(text).not.toContain(host);
    }
    expect(report.instance).toMatchObject({
      images: [
        { image: `<registry>/demo/tiles@${digest}` },
        { image: "<registry>/tools/x:1.0" },
        { image: `ghcr.io/openmapx/api@${digest}` },
        { image: "postgres:18" },
      ],
    });
    expect(report.attention).toMatchObject([
      { key: "extension-demo-unreachable:[link removed]" },
      { key: "job-failed:application:service.restart" },
    ]);
  });

  it("scrubs check ids and leaves out a check whose id no longer fits", () => {
    const report = buildDiagnosticsReport({
      ...input(),
      checks: [
        { id: "service.probe:maps.example.org", status: "fail", message: "x" },
        { id: "service.probe:tiles.vendor.com", status: "fail", message: "x" },
        { id: "service.health:valhalla", service: "valhalla", status: "fail", message: "x" },
      ],
    });
    const text = JSON.stringify(report);
    expect(text).not.toContain("example.org");
    expect(text).not.toContain("vendor.com");
    expect((report.checks as Array<{ id: string }>).map((check) => check.id)).toEqual([
      "service.health:valhalla",
    ]);
    expect(report.omitted).toContain("checks: 2 invalid entries left out");
  });

  it("turns non-finite measurements into null instead of losing the section", () => {
    const report = buildDiagnosticsReport({
      ...input(),
      services: [
        { ...svc("api", "running", "healthy"), cpuPercent: Number.NaN },
        { ...svc("valhalla", "running", "healthy"), memoryBytes: Number.POSITIVE_INFINITY },
      ],
    });
    expect(report.services).toMatchObject([
      { id: "api", cpuPercent: null },
      { id: "valhalla", memoryBytes: null },
    ]);
  });

  it("marks only the section whose copy throws as unavailable", () => {
    const report = buildDiagnosticsReport({
      ...input(),
      instance: { ...instanceFixture(), images: undefined } as unknown as DiagnosticsInstance,
      update: { lastCheck: undefined } as unknown as DiagnosticsUpdateSummary,
    });
    expect(report.instance).toEqual({ unavailable: "invalid section" });
    expect(report.update).toEqual({ unavailable: "invalid section" });
    expect(report.host).toMatchObject({ cpus: 8 });
  });

  it.each(["services", "checks", "attention", "extensions"] as const)(
    "marks a string-valued %s list as an invalid section",
    (section) => {
      const report = buildDiagnosticsReport({
        ...input(),
        [section]: "not-list",
      } as unknown as ReportInput);
      expect(report[section]).toEqual({ unavailable: "invalid section" });
      expect(report.omitted).toEqual([`${section}: unavailable (invalid section)`]);
      expect(report.host).toMatchObject({ cpus: 8 });
    },
  );

  it("keeps a failed section as unavailable and says so", () => {
    const report = buildDiagnosticsReport({
      ...input(),
      storage: { unavailable: "agent timed out" },
    });
    expect(report.storage).toEqual({ unavailable: "agent timed out" });
    expect(report.omitted).toContain("storage: unavailable (agent timed out)");
  });

  it("records a section that fails validation as unavailable", () => {
    const report = buildDiagnosticsReport({
      ...input(),
      storage: { measuredAt: "yesterday", filesystems: [] },
    });
    expect(report.storage).toEqual({ unavailable: "invalid section" });
    expect(report.omitted).toContain("storage: unavailable (invalid section)");
  });

  it("keeps an unavailable reason within its bounds after filtering", () => {
    const report = buildDiagnosticsReport({
      ...input(),
      host: { unavailable: "x".repeat(200) },
      backups: { unavailable: "GET /api/backups failed" },
    });
    expect((report.host as { unavailable: string }).unavailable.length).toBeLessThanOrEqual(64);
    expect((report.backups as { unavailable: string }).unavailable.length).toBeGreaterThan(0);
  });

  it("counts the log lines the filter drops", () => {
    const report = buildDiagnosticsReport({
      ...input(),
      serviceLogs: { traefik: ["GET /tiles/1/2/3 200", "started"], dawarich: ["point", "saved"] },
    });
    expect(report.logs.services.traefik).toEqual(["started"]);
    expect(report.logs.services.dawarich).toEqual([]);
    expect(report.omitted).toContain("logs.services.traefik: 1 line dropped by the filter");
    expect(report.omitted).toContain("logs.services.dawarich: 2 lines dropped by the filter");
  });

  it("keeps the newest lines and entries within the per-section bounds", () => {
    const lines = Array.from({ length: REPORT_SERVICE_LOG_LINES + 50 }, (_, i) => `line ${i}`);
    const apiLogs = Array.from({ length: REPORT_API_LOG_ENTRIES + 10 }, (_, i) => ({
      time: at,
      level: "warn",
      source: "jobs",
      message: `entry ${i}`,
    }));
    const failed = Array.from({ length: REPORT_FAILED_JOBS + 5 }, () => ({
      type: "data.operation.run",
      error: "boom",
      createdAt: at,
      finishedAt: at,
    }));
    const report = buildDiagnosticsReport({
      ...input(),
      serviceLogs: { valhalla: lines },
      apiLogs,
      jobs: { failed },
    });
    expect(report.logs.services.valhalla).toHaveLength(REPORT_SERVICE_LOG_LINES);
    expect(report.logs.services.valhalla?.at(-1)).toBe(`line ${REPORT_SERVICE_LOG_LINES + 49}`);
    expect(report.logs.api).toHaveLength(REPORT_API_LOG_ENTRIES);
    expect(report.logs.api.at(-1)?.message).toBe(`entry ${REPORT_API_LOG_ENTRIES + 9}`);
    expect((report.jobs as { failed: unknown[] }).failed).toHaveLength(REPORT_FAILED_JOBS);
  });

  it("drops an API log entry whose message the filter drops", () => {
    const report = buildDiagnosticsReport({
      ...input(),
      apiLogs: [
        { time: at, level: "warn", source: "http", message: "GET /api/me 500" },
        { time: at, level: "error", source: "jobs", message: "failed" },
      ],
    });
    expect(report.logs.api.map((entry) => entry.message)).toEqual(["failed"]);
    expect(report.omitted).toContain("logs.api: 1 entry dropped by the filter");
  });

  it("shortens logs first to stay within 2 MiB", () => {
    const huge = Array.from({ length: 200 }, (_, i) => `line ${i} ${"x".repeat(400)}`);
    const services = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`svc-${i}`, huge]));
    const report = buildDiagnosticsReport({ ...input(), serviceLogs: services });
    expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThanOrEqual(
      DIAGNOSTICS_REPORT_MAX_BYTES,
    );
    expect(report.logs.services["svc-0"]?.at(-1)).toContain("line 199");
    expect(
      report.omitted.some((entry) => entry.startsWith("logs.services.svc-0: shortened from 200")),
    ).toBe(true);
  });

  it("shortens the API log after the service logs", () => {
    const message = "y".repeat(5000);
    const apiLogs = Array.from({ length: REPORT_API_LOG_ENTRIES }, () => ({
      time: at,
      level: "error",
      source: "jobs",
      message,
    }));
    const huge = Array.from({ length: 200 }, (_, i) => `line ${i} ${"x".repeat(400)}`);
    const report = buildDiagnosticsReport({
      ...input(),
      serviceLogs: { valhalla: huge },
      apiLogs,
    });
    expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThanOrEqual(
      DIAGNOSTICS_REPORT_MAX_BYTES,
    );
    expect(report.logs.api.length).toBeLessThan(REPORT_API_LOG_ENTRIES);
    expect(report.logs.services.valhalla).toEqual([]);
    expect(report.omitted.some((entry) => entry.startsWith("logs.api: shortened from 500"))).toBe(
      true,
    );
  });

  it("marks the largest other section too large when the logs are not enough", () => {
    const wide = "€".repeat(600);
    const report = buildDiagnosticsReport({
      ...input(),
      checks: Array.from({ length: 1024 }, (_, i) => ({
        id: `service.probe:s${i}`,
        status: "warn" as const,
        message: wide,
      })),
      attention: Array.from({ length: 500 }, (_, i) => ({
        key: `storage-low:s${i}`,
        severity: "warning",
        source: "operations",
        title: wide,
        raisedAt: at,
        acknowledged: false,
      })),
    });
    expect(Buffer.byteLength(JSON.stringify(report), "utf8")).toBeLessThanOrEqual(
      DIAGNOSTICS_REPORT_MAX_BYTES,
    );
    expect(report.checks).toEqual({ unavailable: "too large" });
    expect(Array.isArray(report.attention)).toBe(true);
    expect(report.logs.services.valhalla).toEqual([]);
    expect(report.omitted).toContain("checks: unavailable (too large)");
  });

  it("lists the shortening notes ahead of the other omissions", () => {
    const lines = [
      "GET /tiles/1/2/3 200",
      ...Array.from({ length: 199 }, (_, i) => `line ${i} ${"x".repeat(60)}`),
    ];
    const serviceLogs = Object.fromEntries(
      Array.from({ length: 210 }, (_, i) => [`svc-${i}`, lines]),
    );
    const report = buildDiagnosticsReport({ ...input(), serviceLogs });
    expect(Buffer.byteLength(JSON.stringify(report), "utf8")).toBeLessThanOrEqual(
      DIAGNOSTICS_REPORT_MAX_BYTES,
    );
    expect(report.omitted[0]).toMatch(/^logs\.services\.svc-0: shortened from 199 to \d+ lines/);
    expect(report.omitted).toHaveLength(200);
    const smaller = trimDiagnosticsReport(report, Buffer.byteLength(JSON.stringify(report)) - 1);
    expect(smaller.omitted.at(-1)).toBe(report.omitted.at(-1));
    expect(report.omitted.at(-1)).toMatch(/^omitted: \d+ more entries left out$/);
  });

  it("keeps the original API count and omission total across repeated trims", () => {
    const report = buildDiagnosticsReport({
      ...input(),
      serviceLogs: {},
      apiLogs: Array.from({ length: 4 }, () => ({
        time: at,
        level: "warn",
        source: "jobs",
        message: "x".repeat(300),
      })),
      omitted: Array.from({ length: 210 }, (_, i) => `note ${i}`),
    });
    const trim = (value: DiagnosticsReport) =>
      trimDiagnosticsReport(value, Buffer.byteLength(JSON.stringify(value)) - 1);
    const final = trim(trim(report));
    expect(final.omitted.filter((note) => note.startsWith("logs.api: shortened"))).toEqual([
      "logs.api: shortened from 4 to 1 entries to fit 2 MiB",
    ]);
    expect(final.omitted.at(-1)).toBe("omitted: 12 more entries left out");
  });

  it("chooses the services whose logs are included", () => {
    expect(
      servicesNeedingLogs(
        [
          svc("a", "running", "unhealthy"),
          svc("b", "running", "healthy"),
          svc("c", "stopped", null),
          svc("d", "running", "healthy"),
          svc("e", "restarting", null),
          svc("f", "running", "healthy"),
          { ...svc("g", "stopped", null), enabled: false },
        ],
        [
          { id: "service.probe:d", service: "d", status: "fail", message: "502" },
          { id: "service.probe:f", service: "f", status: "warn", message: "slow" },
          { id: "storage:data", status: "fail", message: "full" },
        ],
        ["service-crash-loop:b"],
      ).sort(),
    ).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("chooses services from keys and checks when the inventory is unavailable", () => {
    expect(
      servicesNeedingLogs(
        { unavailable: "agent timed out" },
        [{ id: "service.state:x", service: "x", status: "fail", message: "exited" }],
        ["service-crash-loop:y", "storage-low:data"],
      ).sort(),
    ).toEqual(["x", "y"]);
  });

  it("mirrors the update and backup summaries", () => {
    expectTypeOf<keyof z.output<typeof updateSummarySchema>>().toEqualTypeOf<
      keyof DiagnosticsUpdateSummary
    >();
    expectTypeOf<
      keyof NonNullable<z.output<typeof updateSummarySchema>["lastCheck"]>
    >().toEqualTypeOf<keyof NonNullable<UpdateSummary["lastCheck"]>>();
    expectTypeOf<
      keyof NonNullable<z.output<typeof updateSummarySchema>["lastUpdate"]>
    >().toEqualTypeOf<keyof NonNullable<UpdateSummary["lastUpdate"]>>();
    expectTypeOf<DiagnosticsUpdateSummary>().toExtend<z.input<typeof updateSummarySchema>>();
    expectTypeOf<keyof z.output<typeof backupSummarySchema>>().toEqualTypeOf<
      keyof DiagnosticsBackupSummary
    >();
    expectTypeOf<DiagnosticsBackupSummary>().toExtend<z.input<typeof backupSummarySchema>>();
  });

  // Frozen once released: every later release must read this document, as the
  // first release wrote it. Never edit the fixture.
  it("reads the first report document", () => {
    const raw = readFileSync(new URL("./__fixtures__/report-v1.json", import.meta.url));
    expect(createHash("sha256").update(raw).digest("hex")).toBe(REPORT_V1_SHA256);
    const report: DiagnosticsReport = diagnosticsReportSchema.parse(
      JSON.parse(raw.toString("utf8")) as unknown,
    );
    expect(report.collectedBy).toBe("api");
    expect(report.storage).toEqual({ unavailable: "agent timed out" });
    expect(report.logs.services.valhalla?.length).toBeGreaterThan(0);
    expect(report.update).toMatchObject({ lastCheck: { outcome: "failed" } });
    expect(report.extensions).toMatchObject([{ id: "demo", sourceTrust: "community" }]);
  });
});

const REPORT_V1_SHA256 = "fa4fcf7241e8f5a57d30eb0b8965f8efd7f18778bcc2e48c160a9280acb81ec2";
