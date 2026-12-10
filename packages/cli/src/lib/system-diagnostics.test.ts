import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diagnosticsReportSchema } from "@openmapx/core/diagnostics";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerSystemCommands } from "../commands/system";
import { defaultReportPath, runOnlineDiagnostics } from "./system-diagnostics";

const ORIGIN = "https://maps.example.test";
const REPORT_TEXT = readFileSync(
  join(import.meta.dirname, "../../../core/src/diagnostics/__fixtures__/report-v1.json"),
  "utf8",
);
const REPORT = diagnosticsReportSchema.parse(JSON.parse(REPORT_TEXT));

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function directory() {
  const root = mkdtempSync(join(tmpdir(), "openmapx-diagnostics-client-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const sessionFile = join(root, "session");
  writeFileSync(sessionFile, "better-auth.session_token=synthetic.signed", { mode: 0o600 });
  return { root, sessionFile, out: join(root, "report.json") };
}

interface Request {
  method: string;
  path: string;
  body: unknown;
  redirect: RequestRedirect | undefined;
  cookie: string | null;
}

/** The administrative API as the diagnostics command sees it. */
function api(options: {
  statuses?: string[];
  error?: string;
  report?: string;
  summaryBytes?: number;
  summary?: boolean;
}) {
  const jobId = randomUUID();
  const requests: Request[] = [];
  const statuses = [...(options.statuses ?? ["queued", "running", "succeeded"])];
  const report = options.report ?? REPORT_TEXT;
  const fetch = (async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    requests.push({
      method: init?.method ?? "GET",
      path: `${url.pathname}${url.search}`,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      redirect: init?.redirect,
      cookie: headers.get("cookie"),
    });
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (init?.method === "POST" && url.pathname === "/api/admin/system/diagnostics")
      return json({ ok: true, jobId });
    if (url.pathname === `/api/admin/jobs/${jobId}`) {
      const status = statuses.length > 1 ? (statuses.shift() as string) : (statuses[0] as string);
      return json({
        id: jobId,
        type: "system.diagnostics.collect",
        payload: { report: true },
        error: status === "failed" ? (options.error ?? null) : null,
        progress: null,
        createdBy: "admin",
        actorLabel: "Admin",
        createdAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
        cancelable: true,
        source: "application",
        status,
        result:
          status === "succeeded"
            ? {
                ok: true,
                checks: [],
                ...(options.summary === false
                  ? {}
                  : {
                      reportSummary: {
                        bytes: options.summaryBytes ?? Buffer.byteLength(report),
                        sections: { instance: "available" },
                        omitted: [],
                        logServices: [],
                        added: "by a later release",
                      },
                    }),
              }
            : null,
        logs: [],
        stages: [],
        addedByALaterRelease: true,
      });
    }
    if (url.pathname === `/api/admin/system/diagnostics/${jobId}/report`)
      return new Response(report, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    return json({ error: "unexpected" }, 400);
  }) as typeof globalThis.fetch;
  return { jobId, requests, fetch };
}

describe("runOnlineDiagnostics", () => {
  it("starts a report job, waits for it, downloads the report and writes it privately", async () => {
    const dir = directory();
    const stub = api({});
    const result = await runOnlineDiagnostics({
      apiOrigin: ORIGIN,
      sessionFile: dir.sessionFile,
      out: dir.out,
      fetch: stub.fetch,
      pollMs: 1,
    });
    expect(result).toEqual({ jobId: stub.jobId, path: dir.out });
    expect(stub.requests.filter((r) => r.method === "POST")).toEqual([
      {
        method: "POST",
        path: "/api/admin/system/diagnostics",
        body: { report: true },
        redirect: "error",
        cookie: "better-auth.session_token=synthetic.signed",
      },
    ]);
    const polls = stub.requests.filter((r) => r.path.startsWith("/api/admin/jobs/"));
    expect(polls).toHaveLength(3);
    expect(polls[0]?.path).toBe(`/api/admin/jobs/${stub.jobId}?source=application`);
    const downloads = stub.requests.filter((r) => r.path.endsWith("/report"));
    expect(downloads.map((r) => r.path)).toEqual([
      `/api/admin/system/diagnostics/${stub.jobId}/report`,
    ]);
    expect(stub.requests.every((r) => r.redirect === "error")).toBe(true);
    expect(statSync(dir.out).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(dir.out, "utf8"))).toEqual(REPORT);
  });

  it("rejects with the job's error when the job fails, and writes nothing", async () => {
    const dir = directory();
    const stub = api({ statuses: ["running", "failed"], error: "Checks timed out" });
    await expect(
      runOnlineDiagnostics({
        apiOrigin: ORIGIN,
        sessionFile: dir.sessionFile,
        out: dir.out,
        fetch: stub.fetch,
        pollMs: 1,
      }),
    ).rejects.toThrow(/Checks timed out/);
    expect(existsSync(dir.out)).toBe(false);
    expect(stub.requests.some((r) => r.path.endsWith("/report"))).toBe(false);
  });

  it("refuses a report body it cannot read, and writes nothing", async () => {
    const dir = directory();
    const invalid = JSON.stringify({ ...JSON.parse(REPORT_TEXT), formatVersion: 2 });
    const stub = api({ report: invalid });
    await expect(
      runOnlineDiagnostics({
        apiOrigin: ORIGIN,
        sessionFile: dir.sessionFile,
        out: dir.out,
        fetch: stub.fetch,
        pollMs: 1,
      }),
    ).rejects.toThrow("The API returned a report this CLI cannot read");
    expect(existsSync(dir.out)).toBe(false);
  });

  it("refuses a body that is not JSON, and writes nothing", async () => {
    const dir = directory();
    const stub = api({ report: "<html>proxy error</html>" });
    await expect(
      runOnlineDiagnostics({
        apiOrigin: ORIGIN,
        sessionFile: dir.sessionFile,
        out: dir.out,
        fetch: stub.fetch,
        pollMs: 1,
      }),
    ).rejects.toThrow("The API returned a report this CLI cannot read");
    expect(existsSync(dir.out)).toBe(false);
  });

  it("drops a top-level field a later release added, as the tolerant format reads it", async () => {
    const dir = directory();
    const extended = JSON.stringify({ ...JSON.parse(REPORT_TEXT), addedLater: { x: 1 } });
    const stub = api({ report: extended });
    await runOnlineDiagnostics({
      apiOrigin: ORIGIN,
      sessionFile: dir.sessionFile,
      out: dir.out,
      fetch: stub.fetch,
      pollMs: 1,
    });
    const written = JSON.parse(readFileSync(dir.out, "utf8"));
    expect(written).toEqual(REPORT);
    expect(written).not.toHaveProperty("addedLater");
  });

  it("refuses a download larger than the job's summary says, and writes nothing", async () => {
    const dir = directory();
    const stub = api({ summaryBytes: 100 });
    await expect(
      runOnlineDiagnostics({
        apiOrigin: ORIGIN,
        sessionFile: dir.sessionFile,
        out: dir.out,
        fetch: stub.fetch,
        pollMs: 1,
      }),
    ).rejects.toThrow("The API returned a report this CLI cannot read");
    expect(existsSync(dir.out)).toBe(false);
  });

  it("refuses a succeeded job without a report summary", async () => {
    const dir = directory();
    const stub = api({ summary: false });
    await expect(
      runOnlineDiagnostics({
        apiOrigin: ORIGIN,
        sessionFile: dir.sessionFile,
        out: dir.out,
        fetch: stub.fetch,
        pollMs: 1,
      }),
    ).rejects.toThrow(/without a report/);
    expect(existsSync(dir.out)).toBe(false);
  });

  it("refuses an existing output file before starting a job", async () => {
    const dir = directory();
    writeFileSync(dir.out, "keep");
    const stub = api({});
    await expect(
      runOnlineDiagnostics({
        apiOrigin: ORIGIN,
        sessionFile: dir.sessionFile,
        out: dir.out,
        fetch: stub.fetch,
        pollMs: 1,
      }),
    ).rejects.toThrow(/exists/);
    expect(stub.requests).toEqual([]);
    expect(readFileSync(dir.out, "utf8")).toBe("keep");
  });

  it("gives up after its deadline while the job is still running", async () => {
    const dir = directory();
    const stub = api({ statuses: ["running"] });
    await expect(
      runOnlineDiagnostics({
        apiOrigin: ORIGIN,
        sessionFile: dir.sessionFile,
        out: dir.out,
        fetch: stub.fetch,
        pollMs: 1,
        timeoutMs: 30,
      }),
    ).rejects.toThrow(/did not finish/);
    expect(existsSync(dir.out)).toBe(false);
  });
});

describe("openmapx system diagnostics", () => {
  it("needs a session file only without --offline", async () => {
    const dir = directory();
    const program = new Command().exitOverride();
    registerSystemCommands(program);
    const system = program.commands.find((command) => command.name() === "system");
    const diagnostics = system?.commands.find((command) => command.name() === "diagnostics");
    expect(diagnostics?.options.map((option) => option.long)).toEqual([
      "--out",
      "--offline",
      "--session-file",
      "--api-origin",
      "--allow-loopback-http",
    ]);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const exitCode = process.exitCode;
    try {
      await program.parseAsync(["system", "diagnostics", "--out", dir.out], { from: "user" });
      expect(process.exitCode).toBe(1);
      expect(errors.mock.calls.flat().join(" ")).toContain(
        "Pass --session-file, or --offline to collect without the API",
      );
      expect(existsSync(dir.out)).toBe(false);
    } finally {
      process.exitCode = exitCode;
      errors.mockRestore();
    }
  });
});

describe("defaultReportPath", () => {
  it("names the file by the UTC time in the current directory", () => {
    expect(defaultReportPath(new Date("2026-12-11T08:09:10.123Z"))).toBe(
      "./openmapx-diagnostics-20261211T080910Z.json",
    );
  });
});
