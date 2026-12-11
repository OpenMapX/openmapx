import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diagnosticsReportSchema } from "@openmapx/core/diagnostics";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerSystemCommands } from "../commands/system";
import { defaultReportPath, runOnlineDiagnostics } from "./system-diagnostics";

const offline = vi.hoisted(() => ({
  collect: vi.fn(),
  domain: vi.fn(),
}));
vi.mock("./offline-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./offline-diagnostics")>()),
  collectOfflineReport: offline.collect,
  redactionDomain: offline.domain,
}));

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
beforeEach(() => {
  offline.collect.mockReset();
  offline.domain.mockReset();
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
  /** `start`: nothing answers; `polls`: the job cannot be polled after it was accepted. */
  down?: "start" | "polls";
  /** A job body this CLI cannot read. */
  unreadableJob?: boolean;
  /** How long the poll that reports success takes. */
  successDelayMs?: number;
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
    if (options.down === "start") throw new TypeError("fetch failed");
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (init?.method === "POST" && url.pathname === "/api/admin/system/diagnostics")
      return json({ ok: true, jobId });
    if (url.pathname === `/api/admin/jobs/${jobId}`) {
      if (options.down === "polls") throw new TypeError("fetch failed");
      if (options.unreadableJob) return new Response("<html>bad gateway</html>", { status: 200 });
      const status = statuses.length > 1 ? (statuses.shift() as string) : (statuses[0] as string);
      if (status === "succeeded" && options.successDelayMs)
        await new Promise((resolve) => setTimeout(resolve, options.successDelayMs));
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
        initiator: null,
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

function run(dir: ReturnType<typeof directory>, stub: ReturnType<typeof api>, timeoutMs?: number) {
  return runOnlineDiagnostics({
    apiOrigin: ORIGIN,
    sessionFile: dir.sessionFile,
    out: dir.out,
    fetch: stub.fetch,
    pollMs: 1,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

describe("runOnlineDiagnostics", () => {
  it("starts a report job, waits for it, downloads the report and writes it privately", async () => {
    const dir = directory();
    const stub = api({});
    const result = await run(dir, stub);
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
    expect(readFileSync(dir.out, "utf8")).toBe(REPORT_TEXT);
    expect(diagnosticsReportSchema.parse(JSON.parse(readFileSync(dir.out, "utf8")))).toEqual(
      REPORT,
    );
  });

  it("rejects with the job's error when the job fails, and writes nothing", async () => {
    const dir = directory();
    const stub = api({ statuses: ["running", "failed"], error: "Checks timed out" });
    await expect(run(dir, stub)).rejects.toThrow(
      `Diagnostics job ${stub.jobId} failed: Checks timed out`,
    );
    expect(existsSync(dir.out)).toBe(false);
    expect(stub.requests.some((r) => r.path.endsWith("/report"))).toBe(false);
  });

  it("refuses a report body it cannot read, and writes nothing", async () => {
    const dir = directory();
    const invalid = JSON.stringify({ ...JSON.parse(REPORT_TEXT), formatVersion: 2 });
    const stub = api({ report: invalid });
    await expect(run(dir, stub)).rejects.toThrow("The API returned a report this CLI cannot read");
    expect(existsSync(dir.out)).toBe(false);
  });

  it("refuses a body that is not JSON, and writes nothing", async () => {
    const dir = directory();
    const stub = api({ report: "<html>proxy error</html>" });
    await expect(run(dir, stub)).rejects.toThrow("The API returned a report this CLI cannot read");
    expect(existsSync(dir.out)).toBe(false);
  });

  it("keeps a field a later release added, writing the report as the API stored it", async () => {
    const dir = directory();
    const extended = JSON.stringify({ ...JSON.parse(REPORT_TEXT), addedLater: { x: 1 } });
    const stub = api({ report: extended });
    await run(dir, stub);
    expect(readFileSync(dir.out, "utf8")).toBe(extended);
    expect(JSON.parse(readFileSync(dir.out, "utf8"))).toHaveProperty("addedLater", { x: 1 });
  });

  it("refuses a download larger than the job's summary says, and writes nothing", async () => {
    const dir = directory();
    const stub = api({ summaryBytes: 100 });
    await expect(run(dir, stub)).rejects.toThrow("The API returned a report this CLI cannot read");
    expect(existsSync(dir.out)).toBe(false);
  });

  it("refuses a download shorter than the job's summary says, and writes nothing", async () => {
    const dir = directory();
    const stub = api({ summaryBytes: Buffer.byteLength(REPORT_TEXT) + 1 });
    await expect(run(dir, stub)).rejects.toThrow("The API returned a report this CLI cannot read");
    expect(existsSync(dir.out)).toBe(false);
  });

  it("refuses a succeeded job without a report summary", async () => {
    const dir = directory();
    const stub = api({ summary: false });
    await expect(run(dir, stub)).rejects.toThrow(
      `Diagnostics job ${stub.jobId} finished without a report`,
    );
    expect(existsSync(dir.out)).toBe(false);
  });

  it("refuses an existing output file before starting a job", async () => {
    const dir = directory();
    writeFileSync(dir.out, "keep");
    const stub = api({});
    await expect(run(dir, stub)).rejects.toThrow(/exists/);
    expect(stub.requests).toEqual([]);
    expect(readFileSync(dir.out, "utf8")).toBe("keep");
  });

  it("gives up after its deadline while the job is still running, naming the job", async () => {
    const dir = directory();
    const stub = api({ statuses: ["running"] });
    await expect(run(dir, stub, 30)).rejects.toThrow(
      `Diagnostics job ${stub.jobId} did not finish within 10 minutes; find it in Activity`,
    );
    expect(existsSync(dir.out)).toBe(false);
  });

  it("points to --offline when the API cannot be reached", async () => {
    const dir = directory();
    const stub = api({ down: "start" });
    await expect(run(dir, stub)).rejects.toThrow(
      `The administrative API at ${ORIGIN} could not be reached; run openmapx system diagnostics --offline to build the report on this host`,
    );
    expect(existsSync(dir.out)).toBe(false);
  });

  it("says the API went away while waiting, instead of a timeout", async () => {
    const dir = directory();
    const stub = api({ down: "polls" });
    await expect(run(dir, stub)).rejects.toThrow(
      `could not be reached while waiting for diagnostics job ${stub.jobId}`,
    );
    expect(stub.requests.filter((r) => r.path.startsWith("/api/admin/jobs/"))).toHaveLength(5);
  });

  it("refuses a job answer it cannot read at once", async () => {
    const dir = directory();
    const stub = api({ unreadableJob: true });
    await expect(run(dir, stub)).rejects.toThrow(
      `The API returned diagnostics job ${stub.jobId} in a form this CLI cannot read`,
    );
    expect(stub.requests.filter((r) => r.path.startsWith("/api/admin/jobs/"))).toHaveLength(1);
  });

  it("downloads a report whose job succeeded at the end of the wait", async () => {
    const dir = directory();
    const stub = api({ statuses: ["succeeded"], successDelayMs: 60 });
    await run(dir, stub, 40);
    expect(readFileSync(dir.out, "utf8")).toBe(REPORT_TEXT);
  });
});

async function command(args: string[]) {
  const program = new Command().exitOverride();
  registerSystemCommands(program);
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await program.parseAsync(["system", "diagnostics", ...args], { from: "user" });
    return {
      exitCode: process.exitCode,
      errors: errors.mock.calls.flat().join(" "),
      output: logs.mock.calls.flat().join(" "),
    };
  } finally {
    process.exitCode = exitCode;
    errors.mockRestore();
    logs.mockRestore();
  }
}

describe("openmapx system diagnostics", () => {
  it("needs a session file only without --offline", async () => {
    const dir = directory();
    const program = new Command();
    registerSystemCommands(program);
    const system = program.commands.find((entry) => entry.name() === "system");
    const diagnostics = system?.commands.find((entry) => entry.name() === "diagnostics");
    expect(diagnostics?.options.map((option) => option.long)).toEqual([
      "--out",
      "--offline",
      "--session-file",
      "--api-origin",
      "--allow-loopback-http",
    ]);
    const result = await command(["--out", dir.out]);
    expect(result.exitCode).toBe(1);
    expect(result.errors).toContain("Pass --session-file, or --offline to collect without the API");
    expect(existsSync(dir.out)).toBe(false);
  });

  it("collects offline without a session and writes the report privately", async () => {
    const dir = directory();
    offline.domain.mockReturnValue("maps.example.org");
    offline.collect.mockResolvedValue(REPORT);
    const result = await command(["--offline", "--out", dir.out]);
    expect(result.exitCode).toBeUndefined();
    expect(offline.collect).toHaveBeenCalledTimes(1);
    expect(offline.collect.mock.calls[0]?.[0]).toMatchObject({ domain: "maps.example.org" });
    expect(statSync(dir.out).mode & 0o777).toBe(0o600);
    expect(diagnosticsReportSchema.parse(JSON.parse(readFileSync(dir.out, "utf8")))).toEqual(
      REPORT,
    );
    expect(result.output).toContain("Read it before you share it.");
  });

  it("refuses an existing --out before collecting offline", async () => {
    const dir = directory();
    writeFileSync(dir.out, "keep");
    const result = await command(["--offline", "--out", dir.out]);
    expect(result.exitCode).toBe(1);
    expect(result.errors).toContain("already exists");
    expect(offline.collect).not.toHaveBeenCalled();
    expect(readFileSync(dir.out, "utf8")).toBe("keep");
  });

  it("writes nothing offline when the domain to redact cannot be read", async () => {
    const dir = directory();
    offline.domain.mockImplementation(() => {
      throw new Error("infra/docker/.env cannot be read; nothing was written");
    });
    const result = await command(["--offline", "--out", dir.out]);
    expect(result.exitCode).toBe(1);
    expect(offline.collect).not.toHaveBeenCalled();
    expect(existsSync(dir.out)).toBe(false);
  });

  it("refuses API options together with --offline", async () => {
    const dir = directory();
    for (const extra of [
      ["--session-file", dir.sessionFile],
      ["--api-origin", ORIGIN],
      ["--allow-loopback-http"],
    ]) {
      const result = await command(["--offline", "--out", dir.out, ...extra]);
      expect(result.exitCode).toBe(1);
      expect(result.errors).toContain("--offline reaches no API");
    }
    expect(offline.collect).not.toHaveBeenCalled();
  });
});

describe("defaultReportPath", () => {
  it("names the file by the UTC time in the current directory", () => {
    expect(defaultReportPath(new Date("2026-12-11T08:09:10.123Z"))).toBe(
      "./openmapx-diagnostics-20261211T080910Z.json",
    );
  });
});
