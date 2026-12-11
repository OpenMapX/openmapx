import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttentionItem } from "@openmapx/core/api-contracts";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAttentionCommand } from "./attention";

const COOKIE = "better-auth.session_token=synthetic-session.signature";
const ITEMS: AttentionItem[] = [
  {
    key: "service-unhealthy:api",
    severity: "critical",
    source: "operations",
    title: "The api service is unhealthy",
    detail: null,
    action: { label: "Open services", href: "/admin/system/services" },
    clearance: "condition",
    acknowledgedAt: null,
    raisedAt: "2026-11-25T08:15:42.000Z",
    updatedAt: "2026-11-25T08:15:42.000Z",
  },
  {
    key: "backup-stale",
    severity: "warning",
    source: "backups",
    title: "No recent backup",
    detail: "The newest backup is 3 days old",
    action: null,
    clearance: "condition",
    acknowledgedAt: "2026-11-25T09:00:00.000Z",
    raisedAt: "2026-11-24T00:00:00.000Z",
    updatedAt: "2026-11-25T09:00:00.000Z",
  },
];

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let savedExitCode: typeof process.exitCode;
let sessionDir: string;
let sessionFile: string;

const run = (...args: string[]) => {
  const program = new Command()
    .exitOverride()
    .configureOutput({ writeErr: (message) => console.error(message) });
  registerAttentionCommand(program);
  return program.parseAsync(["attention", ...args, "--session-file", sessionFile], {
    from: "user",
  });
};
const stdout = () => vi.mocked(console.log).mock.calls.flat().join("\n");
const stderr = () => vi.mocked(console.error).mock.calls.flat().join("\n");

beforeEach(() => {
  savedExitCode = process.exitCode;
  process.exitCode = 0;
  sessionDir = mkdtempSync(join(tmpdir(), "openmapx-cli-attention-"));
  sessionFile = join(sessionDir, "admin-session");
  writeFileSync(sessionFile, COOKIE, { mode: 0o600 });
  chmodSync(sessionFile, 0o600);
  vi.stubEnv("DOMAIN", "maps.example.test");
  fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ items: ITEMS }));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  rmSync(sessionDir, { recursive: true, force: true });
  process.exitCode = savedExitCode;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("openmapx attention", () => {
  it("reads the stored list as the administrator session, refusing redirects", async () => {
    await run();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://maps.example.test/api/admin/attention");
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("cookie")).toBe(COOKIE);
  });

  it("prints a table of severity, key, title, raised and acknowledged", async () => {
    await run();
    expect(process.exitCode).toBe(0);
    const out = stdout();
    for (const value of [
      "Severity",
      "Key",
      "Title",
      "Raised",
      "Acknowledged",
      "critical",
      "service-unhealthy:api",
      "The api service is unhealthy",
      "2026-11-25 08:15 UTC",
      "warning",
      "backup-stale",
      "2026-11-25 09:00 UTC",
    ])
      expect(out).toContain(value);
    expect(out).not.toContain("undefined");
    expect(stderr()).toBe("");
  });

  it("says so when nothing needs attention", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ items: [] }));
    await run();
    expect(process.exitCode).toBe(0);
    expect(stdout()).toContain("Nothing needs attention");
  });

  it("prints the response body as JSON with --json", async () => {
    await run("--json");
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(stdout())).toEqual({ items: ITEMS });
  });

  it("reads a later release's list: extra fields and an unknown severity", async () => {
    const later = {
      items: [
        {
          ...ITEMS[0],
          severity: "urgent",
          runbook: "restart-api",
          action: { label: "Open services", href: "/admin/system/services", icon: "server" },
        },
      ],
      cursor: null,
    };
    fetchMock.mockImplementation(async () => Response.json(later));
    await run();
    expect(process.exitCode).toBe(0);
    expect(stdout()).toContain("urgent");
    expect(stdout()).toContain("The api service is unhealthy");

    vi.mocked(console.log).mockClear();
    await run("--json");
    expect(process.exitCode).toBe(0);
    expect(JSON.parse(stdout())).toEqual(later);
  });

  it("replaces control characters in the table but not in --json", async () => {
    const title = "Ext\u001b[31m forged\nrow\u009b";
    fetchMock.mockImplementation(async () => Response.json({ items: [{ ...ITEMS[0], title }] }));
    await run();
    expect(process.exitCode).toBe(0);
    const out = stdout();
    expect(out).toContain("Ext [31m forged row");
    expect(out).not.toContain("\u001b");
    expect(out).not.toContain("\u009b");
    expect(out).not.toContain("forged\nrow");

    vi.mocked(console.log).mockClear();
    await run("--json");
    expect(JSON.parse(stdout()).items[0].title).toBe(title);
  });

  it("explains a 401 and exits 1", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: "Unauthorized" }, { status: 401 }));
    await run();
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("The session file is not valid for this API");
    expect(stdout()).toBe("");
  });

  it("names the status of another refusal and exits 1", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: "Forbidden" }, { status: 403 }));
    await run("--json");
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("HTTP 403");
    expect(stdout()).toBe("");
  });

  it("refuses a body it cannot read and exits 1", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ items: [{ key: 1 }] }));
    await run();
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("cannot read");
  });

  it("explains an API that does not answer in time and exits 1", async () => {
    fetchMock.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
    await run();
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("did not answer within 30 seconds");
  });

  it("explains an unreachable API and exits 1", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await run();
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("could not be reached");
  });

  it("refuses an unsafe session file without a request", async () => {
    chmodSync(sessionFile, 0o644);
    await run();
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("Admin session file must contain only");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
