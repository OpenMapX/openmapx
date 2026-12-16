import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { AdminExtensionInstallPreview } from "@openmapx/core/api-contracts";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerExtCommands } from "../src/commands/ext";
import { runsInAgent } from "../src/lib/agent-integrations";
import { SETTING_FILE_MAX_BYTES } from "../src/lib/extension-admin";

// Review, install, update and the lifecycle changes go through the host
// transport: each has a spy and one error class whose message the CLI may print.
const transport = vi.hoisted(() => {
  class HostExtensionError extends Error {}
  return {
    HostExtensionError,
    previewHostExtension: vi.fn(),
    installHostExtension: vi.fn(),
    updateHostExtension: vi.fn(),
    changeHostExtension: vi.fn(),
  };
});
vi.mock("../src/lib/extension-host", () => transport);
const { HostExtensionError } = transport;
// The backup before an update, on the host.
const backups = vi.hoisted(() => ({ createPreExtensionUpdateBackup: vi.fn() }));
vi.mock("../src/commands/backup", () => backups);
const BACKUP = "pre-extension-update-synthetic-2026-12-15T00-00-00Z";
vi.mock("../src/lib/agent-integrations", async (original) => ({
  ...(await original<typeof import("../src/lib/agent-integrations")>()),
  runsInAgent: vi.fn(() => false),
}));

const fingerprint = "b".repeat(64);
/** A control, line separator or direction override a terminal would act on. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it detects
const TERMINAL_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const rating = {
  score: 4,
  grants: [],
  hostPorts: 2,
  secretCount: 1,
  deploymentVariables: ["PUBLIC_URL", "CALLBACK_URL"],
  factors: ["host ports", "deployment configuration"],
};
const previewService: AdminExtensionInstallPreview["services"][number] = {
  id: "synthetic-service",
  name: "Synthetic service",
  version: "2",
  optional: false,
  repositoryCommit: "a".repeat(40),
  imageDigest: `sha256:${"c".repeat(64)}`,
  hostPorts: [
    { host: 8080, container: 80, protocol: "tcp", bindAddress: "::" },
    { host: 5353, container: 53, protocol: "udp", bindAddress: "127.0.0.1" },
  ],
  grants: [
    {
      id: "database-role:demo_writer",
      kind: "database-role",
      subject: "demo_writer",
      risk: "elevated",
    },
    { id: "reachable-by-platform", kind: "reachable-by-platform", risk: "elevated" },
  ],
  securityRating: rating,
};
const preview: AdminExtensionInstallPreview = {
  extension: { id: "synthetic", name: "Synthetic bundle", version: "2" },
  sourceTrust: "community",
  sourceUrl: null,
  changelog: null,
  code: { backend: false, web: false },
  integrations: [],
  services: [previewService],
  databaseRoles: [],
  missingHostPaths: [],
  providedCapabilities: [],
  settings: [
    {
      key: "instanceId",
      secret: false,
      generated: false,
      required: true,
      hasValue: false,
      targets: [{ component: "service:synthetic-service", key: "INSTANCE_ID" }],
    },
  ],
  changes: null,
  warnings: [],
  problems: [],
  confirmation: fingerprint,
};
const noPorts: AdminExtensionInstallPreview = {
  ...preview,
  services: [],
};
const catalogStatus = {
  catalogSource: { mode: "latest", read: "latest" },
  revocationCheckedAt: null,
  revocationCheckEnabled: true,
} as const;
const catalogEntry = {
  id: "synthetic",
  name: "Synthetic bundle",
  trust: "community",
  components: { services: 1, integrations: 2 },
  compatible: true,
  platformVersion: "1",
  installed: true,
  installedVersion: "1",
  installedCritical: null,
  hasUpdate: true,
  removed: null,
  critical: null,
  prereleaseAvailable: false,
  status: "community",
  prerelease: false,
  showPrereleases: false,
  changelog: null,
};
const installed = {
  id: "synthetic",
  name: "Synthetic bundle",
  sourceTrust: "community",
  installedVersion: "1",
  sourceUrl: null,
  installedAt: "2026-10-21T00:00:00.000Z",
  updatedAt: "2026-10-21T00:00:00.000Z",
  components: [
    { kind: "service", componentId: "synthetic-service", securityRating: rating },
    { kind: "integration", componentId: "synthetic-ui", enabled: true },
  ],
  hasUpdate: true,
  latestVersion: "2",
  critical: null,
  enabled: true,
  disabledReason: null,
  advisoryKey: null,
  pendingErasures: 0,
  showPrereleases: false,
  prereleaseAvailable: false,
  changelog: null,
  hasSettings: false,
};
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let savedExitCode: typeof process.exitCode;

function makeProgram(): Command {
  const program = new Command()
    .exitOverride()
    .configureOutput({ writeErr: (message) => console.error(message) });
  registerExtCommands(program);
  return program;
}
const COOKIE = "better-auth.session_token=synthetic-session.signature";
let sessionDir: string;
let sessionFile: string;
function writeSession(name: string, cookie: string, mode = 0o600): string {
  const path = join(sessionDir, name);
  writeFileSync(path, cookie, { mode });
  chmodSync(path, mode);
  return path;
}
/** Every API action takes the administrator session file. */
const withSession = (args: string[]) =>
  args.includes("--session-file") ? args : [...args, "--session-file", sessionFile];
const run = (...args: string[]) =>
  makeProgram().parseAsync(["ext", ...withSession(args)], { from: "user" });
/** Review, install, update and the lifecycle changes run on the host, without a session. */
const host = (...args: string[]) => makeProgram().parseAsync(["ext", ...args], { from: "user" });
const hostPreview = transport.previewHostExtension;
const hostInstall = transport.installHostExtension;
const hostUpdate = transport.updateHostExtension;
function reviewedBy(...reviews: AdminExtensionInstallPreview[]): void {
  for (const review of reviews) hostPreview.mockResolvedValueOnce(structuredClone(review));
}
function expectNoHostChange(): void {
  expect(hostInstall).not.toHaveBeenCalled();
  expect(hostUpdate).not.toHaveBeenCalled();
  expect(transport.changeHostExtension).not.toHaveBeenCalled();
}
async function expectHostFailure(args: string[]): Promise<void> {
  await host(...args);
  expect(process.exitCode).toBe(1);
  expect(stderr()).not.toBe("");
  expect(stdout()).not.toMatch(/queued|undefined|job-synthetic-1/);
  expect(`${stdout()}${stderr()}`).not.toContain("SECRET_SENTINEL");
  expect(fetchMock).not.toHaveBeenCalled();
}
function request(index = 0): { url: string; init: RequestInit } {
  const call = fetchMock.mock.calls[index];
  if (!call) throw new Error(`Missing request ${index}`);
  return { url: String(call[0]), init: call[1] ?? {} };
}
const stdout = () => vi.mocked(console.log).mock.calls.flat().join("\n");
const stderr = () => vi.mocked(console.error).mock.calls.flat().join("\n");
function respond(data: unknown, status = 200, headers?: HeadersInit): Response {
  return Response.json(data, { status, headers });
}
async function expectFailure(args: string[], calls = 1): Promise<void> {
  await run(...args);
  expect(process.exitCode).toBe(1);
  expect(stderr()).not.toBe("");
  expect(stdout()).not.toMatch(/queued|undefined|job-synthetic-1/);
  expect(`${stdout()}${stderr()}`).not.toContain("SECRET_SENTINEL");
  expect(fetchMock).toHaveBeenCalledTimes(calls);
}

beforeEach(() => {
  savedExitCode = process.exitCode;
  process.exitCode = 0;
  sessionDir = mkdtempSync(join(tmpdir(), "openmapx-cli-ext-"));
  sessionFile = writeSession("admin-session", COOKIE);
  vi.stubEnv("DOMAIN", "maps.example.test");
  fetchMock = vi.fn<typeof fetch>().mockResolvedValue(respond({ extensions: [] }));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("Unexpected immediate process.exit");
  });
  vi.mocked(runsInAgent).mockReset().mockReturnValue(false);
  // An unexpected host call fails with text that must never be printed.
  for (const spy of [hostPreview, hostInstall, hostUpdate, transport.changeHostExtension])
    spy.mockReset().mockRejectedValue(new Error("SECRET_SENTINEL unexpected host call"));
  backups.createPreExtensionUpdateBackup.mockReset().mockResolvedValue({ name: BACKUP });
});
afterEach(() => {
  rmSync(sessionDir, { recursive: true, force: true });
  process.exitCode = savedExitCode;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("extension CLI through the final generated SDK", () => {
  it("lists authoritative installed rows with an unavailable update comparison", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ extensions: [{ ...installed, hasUpdate: null, latestVersion: null }] }),
    );
    await run("list");
    expect(process.exitCode).toBe(0);
    expect(stdout()).toContain("synthetic");
    expect(stdout()).toContain("Update status unavailable");
    expect(stderr()).toBe("");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("uses generated query encoding and preserves the catalog table and unknown version", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ entries: [catalogEntry], total: 1, revocationDataStale: false, ...catalogStatus }),
    );
    await run("browse", "-q", "map / %?#雪", "--trust", "community", "--type", "service");
    expect(request().url).toBe(
      "https://maps.example.test/api/admin/extensions/catalog?q=map+%2F+%25%3F%23%E9%9B%AA&trust=community&type=service",
    );
    expect(request().init.method).toBe("GET");
    for (const value of [
      "ID",
      "Name",
      "Version",
      "Trust",
      "Components",
      "State",
      "Synthetic bundle",
      "Version unknown",
      "1s/2i",
      "update",
    ])
      expect(stdout()).toContain(value);
    expect(stdout()).not.toContain("undefined");
  });
  it("preserves browse and installed empty states", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ entries: [], total: 0, revocationDataStale: false, ...catalogStatus }),
    );
    await run("browse");
    await run("list");
    expect(stdout()).toContain("(catalog is empty)");
    expect(stdout()).toContain("(no extensions installed)");
    expect(request().url).toBe("https://maps.example.test/api/admin/extensions/catalog");
  });
  it("preserves installed component labels and update arrows", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ extensions: [installed, { ...installed, id: "unknown", latestVersion: null }] }),
    );
    await run("list");
    for (const value of [
      "synthetic",
      "community",
      "s:synthetic-service, i:synthetic-ui",
      "→ 2",
      "→ Version unknown",
    ])
      expect(stdout()).toContain(value);
  });
  it("selects the administrator API origin from https://DOMAIN, or --api-origin, late per action", async () => {
    vi.stubEnv("OPENMAPX_API_URL", "https://ignored.test/");
    await run("list");
    vi.stubEnv("DOMAIN", "other.example.test");
    await run("list");
    await run("list", "--api-origin", "https://admin.example.test");
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://maps.example.test/api/admin/extensions/installed",
      "https://other.example.test/api/admin/extensions/installed",
      "https://admin.example.test/api/admin/extensions/installed",
    ]);
  });
  it("sends the session cookie and its origin, omits browser credentials and refuses redirects", async () => {
    await run("list");
    const { init } = request();
    const headers = new Headers(init.headers);
    expect(headers.get("cookie")).toBe(COOKIE);
    expect(headers.get("origin")).toBe("https://maps.example.test");
    expect(headers.has("authorization")).toBe(false);
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("error");
    expect(`${stdout()}${stderr()}`).not.toContain("synthetic-session");
  });
  it("requires --session-file before any request", async () => {
    await expect(makeProgram().parseAsync(["ext", "list"], { from: "user" })).rejects.toMatchObject(
      { code: "commander.missingMandatoryOptionValue" },
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each([
    ["a session file others can read", () => writeSession("open", COOKIE, 0o644)],
    ["a file that is not a session cookie", () => writeSession("other", "token=SECRET_SENTINEL")],
  ])("refuses %s without sending anything", async (_label, write) => {
    await run("list", "--session-file", write());
    expect(process.exitCode).toBe(1);
    expect(stderr()).toMatch(/Admin session file must contain only a Better Auth session cookie/);
    expect(stderr()).not.toContain("SECRET_SENTINEL");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("refuses a plain HTTP origin unless loopback HTTP is explicitly allowed", async () => {
    await run("list", "--api-origin", "http://maps.example.test");
    expect(process.exitCode).toBe(1);
    expect(stderr()).toMatch(/Use an HTTPS API origin/);
    expect(fetchMock).not.toHaveBeenCalled();
    process.exitCode = 0;
    await run("list", "--api-origin", "http://127.0.0.1:3001", "--allow-loopback-http");
    expect(process.exitCode).toBe(0);
    expect(request().url).toBe("http://127.0.0.1:3001/api/admin/extensions/installed");
  });
  it("reports EXTENSION_CATALOG_UNAVAILABLE by code when browse cannot read any catalogue", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ code: "EXTENSION_CATALOG_UNAVAILABLE", error: "Catalog acquisition failed" }, 400),
    );
    await expectFailure(["browse"]);
    expect(stderr()).toContain(
      'HTTP 400 EXTENSION_CATALOG_UNAVAILABLE: "Catalog acquisition failed"',
    );
  });
  it("prints why browse was refused for a refusal the platform names, escaped for the terminal", async () => {
    const reason = "Catalog acquisition failed: \u001b[31mtry again";
    fetchMock.mockResolvedValueOnce(
      respond({ code: "EXTENSION_CATALOG_UNAVAILABLE", error: reason }, 400),
    );
    await expectFailure(["browse"]);
    expect(stderr()).toContain(`HTTP 400 EXTENSION_CATALOG_UNAVAILABLE: ${JSON.stringify(reason)}`);
    expect(stderr()).not.toContain("\u001b");
  });

  it("keeps the text of a refusal with a code it does not know to itself", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ code: "SOMETHING_ELSE", error: "SECRET_SENTINEL" }, 400),
    );
    await expectFailure(["list"]);
    expect(stderr()).toContain("HTTP 400: Extension request rejected");
  });

  it("retries the recovery of a stuck extension job", async () => {
    const jobId = "0193e4a0-0000-7000-8001-000000000001";
    fetchMock.mockResolvedValueOnce(respond({ ok: true }));
    await run("recover", jobId);
    expect(process.exitCode).toBe(0);
    expect(request().url).toBe(`https://maps.example.test/api/admin/jobs/${jobId}/retry-recovery`);
    expect(request().init.method).toBe("POST");
    expect(stdout()).toContain(`The rollback of job ${jobId} is tried again`);
  });
  it("says why a recovery cannot be retried, and refuses an id that is not a job's", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ error: "Job is not an extension change waiting to finish its rollback" }, 409),
    );
    await expectFailure(["recover", "0193e4a0-0000-7000-8001-000000000001"]);
    expect(stderr()).toContain("not waiting to finish its rollback");
    fetchMock.mockClear();
    await run("recover", "not-a-job");
    expect(process.exitCode).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(["browse", "list"])(
    "%s sends the administrator session without browser credentials on every request",
    async (action) => {
      if (action === "browse")
        fetchMock.mockResolvedValueOnce(
          respond({ entries: [], total: 0, revocationDataStale: false, ...catalogStatus }),
        );
      await run(action);
      expect(process.exitCode).toBe(0);
      for (const [, init] of fetchMock.mock.calls) {
        const headers = new Headers(init?.headers);
        expect(init?.credentials).toBe("omit");
        expect(init?.redirect).toBe("error");
        expect(headers.get("cookie")).toBe(COOKIE);
        expect(headers.get("origin")).toBe("https://maps.example.test");
      }
      expect(`${stdout()}${stderr()}`).not.toContain("synthetic-session");
    },
  );
});

describe("safe finite CLI failures without retry", () => {
  it.each([400, 401, 403, 413, 415, 500])("declared HTTP %s is safe", async (status) => {
    fetchMock.mockResolvedValueOnce(
      respond({ error: "SECRET_SENTINEL https://private.test/token" }, status),
    );
    await expectFailure(["list"]);
    expect(stderr()).toContain(`HTTP ${status}`);
  });
  it.each(["browse", "list"])("all %s failures exit nonzero on safe stderr", async (action) => {
    fetchMock.mockResolvedValueOnce(respond({ error: "SECRET_SENTINEL" }, 403));
    await expectFailure([action]);
  });
  it("a read reports declared 429 Retry-After safely and never retries", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ error: "SECRET_SENTINEL", retryAfter: 30 }, 429, { "Retry-After": "30" }),
    );
    await expectFailure(["list"], 1);
    expect(stderr()).toContain("429");
    expect(stderr()).toContain("30");
    expect(stderr()).toMatch(/Retry-After/);
    expect(stderr()).toContain("No automatic retry was made.");
  });
  it.each([
    [
      "wrong media",
      () => new Response("SECRET_SENTINEL", { headers: { "content-type": "text/html" } }),
    ],
    [
      "malformed JSON",
      () =>
        new Response('{"SECRET_SENTINEL":', { headers: { "content-type": "application/json" } }),
    ],
    ["incomplete success", () => respond({ extensions: [{}], secret: "SECRET_SENTINEL" })],
    ["undeclared success", () => respond({ extensions: [], secret: "SECRET_SENTINEL" }, 201)],
    [
      "oversized success",
      () => respond({ extensions: [], secret: `SECRET_SENTINEL${"x".repeat(8 * 1024 * 1024)}` }),
    ],
    ["oversized error", () => respond({ error: `SECRET_SENTINEL${"x".repeat(64 * 1024)}` }, 400)],
    ["wrong error media", () => new Response("SECRET_SENTINEL", { status: 500 })],
    ["undeclared error", () => respond({ error: "SECRET_SENTINEL" }, 502)],
  ] as const)("rejects %s via the real transport", async (_name, response) => {
    fetchMock.mockResolvedValueOnce(response());
    await expectFailure(["list"]);
  });
  it("does not reflect a malformed Retry-After header", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ error: "SECRET_SENTINEL", retryAfter: 30 }, 429, {
        "Retry-After": "SECRET_SENTINEL",
      }),
    );
    await expectFailure(["list"]);
  });
  it("does not expose fetch exceptions or the session cookie", async () => {
    sessionFile = writeSession("sentinel", "better-auth.session_token=SECRET_SENTINEL");
    fetchMock.mockRejectedValueOnce(new Error("SECRET_SENTINEL private path"));
    await expectFailure(["list"]);
  });
  it("bounds a stalled error body without printing the response payload", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    fetchMock.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"error":"SECRET_SENTINEL'));
          },
          cancel,
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      ),
    );
    let settled = false;
    const pending = run("list").then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    await pending;
    expect(process.exitCode).toBe(1);
    expect(stderr()).toMatch(/without a confirmed result/);
    expect(stderr()).not.toContain("SECRET_SENTINEL");
    expect(stdout()).toBe("");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["browse", 30_000],
    ["list", 30_000],
  ] as const)(
    "%s uses the finite %sms deadline through stalled response bodies",
    async (action, deadline) => {
      vi.useFakeTimers();
      const cancel = vi.fn();
      fetchMock.mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"SECRET_SENTINEL":'));
            },
            cancel,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      let settled = false;
      let rejected: unknown;
      const pending = run(action).then(
        () => {
          settled = true;
        },
        (error: unknown) => {
          rejected = error;
          settled = true;
        },
      );
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await pending;
      expect(rejected).toBeUndefined();
      expect(process.exitCode).toBe(1);
      expect(stderr()).toMatch(/without a confirmed result/);
      expect(stderr()).toMatch(/Activity/);
      expect(stderr()).not.toContain("SECRET_SENTINEL");
      expect(stdout()).not.toMatch(/queued|undefined/);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(request().init.signal?.aborted).toBe(true);
    },
  );
});
describe("review, install and update on the host", () => {
  const queued = { jobId: "job-synthetic-1" };
  const withSecret: AdminExtensionInstallPreview = {
    ...preview,
    settings: [
      ...preview.settings,
      {
        key: "relayToken",
        secret: true,
        generated: false,
        required: false,
        hasValue: false,
        targets: [{ component: "service:synthetic-service", key: "RELAY_TOKEN" }],
      },
    ],
  };
  async function withStandardInput(value: Readable, action: () => Promise<unknown>) {
    const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
    Object.defineProperty(process, "stdin", { configurable: true, value });
    try {
      await action();
    } finally {
      if (stdin) Object.defineProperty(process, "stdin", stdin);
    }
  }

  describe("without the API", () => {
    it.each([
      ["preview", ["preview", "synthetic"]],
      ["install", ["install", "synthetic", "--confirmation", fingerprint]],
      ["update", ["update", "synthetic", "--confirmation", fingerprint]],
    ])("%s refuses the session, cookie and API origin options", async (_action, args) => {
      for (const extra of [
        ["--session-file", sessionFile],
        ["--cookie", COOKIE],
        ["--api-origin", "https://maps.example.test"],
        ["--allow-loopback-http"],
      ]) {
        await expect(host(...args, ...extra)).rejects.toMatchObject({
          code: "commander.unknownOption",
        });
      }
      expect(hostPreview).not.toHaveBeenCalled();
      expectNoHostChange();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(`${stdout()}${stderr()}`).not.toContain("synthetic-session");
    });

    it.each([
      ["preview", ["preview", "synthetic"]],
      ["install", ["install", "synthetic", "--confirmation", fingerprint]],
      ["update", ["update", "synthetic", "--confirmation", fingerprint]],
    ])("%s sends no HTTP request when it succeeds", async (action, args) => {
      reviewedBy(noPorts);
      hostInstall.mockResolvedValueOnce(queued);
      hostUpdate.mockResolvedValueOnce(queued);
      await host(...args);
      expect(process.exitCode).toBe(0);
      expect(hostPreview).toHaveBeenCalledTimes(1);
      expect(hostInstall).toHaveBeenCalledTimes(action === "install" ? 1 : 0);
      expect(hostUpdate).toHaveBeenCalledTimes(action === "update" ? 1 : 0);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("inside the operations agent", () => {
    beforeEach(() => {
      vi.mocked(runsInAgent).mockReturnValue(true);
      vi.mocked(process.exit).mockImplementation((code) => {
        throw new Error(`exit:${code ?? 0}`);
      });
    });

    it.each([
      ["ext preview", ["preview", "synthetic"]],
      ["ext install", ["install", "synthetic", "--confirmation", fingerprint]],
      ["ext update", ["update", "synthetic", "--confirmation", fingerprint]],
    ])("%s refuses before it reads a setting or asks the host", async (command, args) => {
      const settings =
        args[0] === "preview" ? [] : ["--set-file", `relayToken=${sessionDir}/missing`];
      await expect(host(...args, ...settings)).rejects.toThrow("exit:1");
      expect(stderr()).toContain(
        `openmapx ${command} runs on the host only, never in the operations agent.`,
      );
      expect(stderr()).not.toContain("cannot be read");
      expect(hostPreview).not.toHaveBeenCalled();
      expectNoHostChange();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("preview", () => {
    it("prints the complete inspected review, including IPv6/protocol/commit/security/provenance/fingerprint", async () => {
      reviewedBy(preview);
      await host("preview", "synthetic");
      expect(hostPreview).toHaveBeenCalledWith({ id: "synthetic" });
      const rendered = vi
        .mocked(console.log)
        .mock.calls.map(([value]) => String(value))
        .find((value) => value.startsWith("{"));
      expect(JSON.parse(rendered ?? "null")).toEqual(preview);
      expect(stdout()).toContain("may fetch");
      expect(stdout()).toContain(
        "Service synthetic-service: grants database-role:demo_writer, reachable-by-platform; host ports 8080/tcp/::, 5353/udp/127.0.0.1",
      );
      expect(stdout()).toContain("Required settings: instanceId");
      expect(stdout()).toContain(`Confirmation: ${fingerprint}`);
      expect(process.exitCode).toBe(0);
    });

    it("reviews a direct manifest URL by that URL", async () => {
      const url = "https://example.test/extension.json?q=a%2Fb#snapshot";
      reviewedBy(preview);
      await host("preview", url);
      expect(hostPreview).toHaveBeenCalledWith({ manifestUrl: url });
    });

    it("states in plain words when an extension runs API or browser code or is unreviewed", async () => {
      reviewedBy(
        {
          ...preview,
          sourceTrust: "community",
          code: { backend: true, web: true },
          integrations: [{ id: "synthetic-ui", sha256: "d".repeat(64), backend: true, web: true }],
        },
        {
          ...preview,
          sourceTrust: "verified",
          code: { backend: false, web: false },
          integrations: [
            { id: "synthetic-static", sha256: "e".repeat(64), backend: false, web: false },
          ],
        },
      );
      await host("preview", "synthetic");
      expect(stdout()).toContain(
        "Integration synthetic-ui runs code in the API process with full access to this instance, its database, its credentials and its users' data.",
      );
      expect(stdout()).toContain(
        "Integration synthetic-ui runs code in every visitor's browser (and the mobile app's web view) with the page's full access to the visitor's session, account and data.",
      );
      expect(stdout()).toContain("Nobody at OpenMapX has reviewed Synthetic bundle.");

      vi.mocked(console.log).mockClear();
      await host("preview", "synthetic");
      expect(stdout()).not.toContain("runs code in the API process");
      expect(stdout()).not.toContain("runs code in every visitor's browser");
      expect(stdout()).not.toContain("Nobody at OpenMapX has reviewed");
    });

    it("names the integrations, code and trust change an update brings", async () => {
      reviewedBy({
        ...preview,
        changes: {
          grants: [],
          addedHostPorts: [],
          addedRequiredSettings: [],
          addedIntegrations: ["synthetic-ui"],
          addedCode: { backend: true, web: false },
          trustChange: { from: "verified", to: "community" },
          reviewRequired: true,
        },
      });
      await host("preview", "synthetic");
      expect(stdout()).toContain(
        "Changes against the installed version: integrations: synthetic-ui; code that runs in the API; trust: verified to community",
      );
    });

    it("prints the problems instead of a confirmation when the install cannot work here", async () => {
      reviewedBy({ ...preview, problems: ["Host path /srv/x does not exist"], confirmation: null });
      await host("preview", "synthetic");
      expect(stdout()).toContain("Problem: Host path /srv/x does not exist");
      expect(stdout()).toContain("Confirmation: none, because of the problems above.");
    });

    it("prints nothing of a review that is not a complete disclosure", async () => {
      const { deploymentVariables: _missing, ...incompleteRating } = rating;
      hostPreview.mockResolvedValueOnce({
        ...preview,
        services: [{ ...previewService, securityRating: incompleteRating }],
        // biome-ignore lint/suspicious/noExplicitAny: an invalid answer from the host
      } as any);
      await expectHostFailure(["preview", "synthetic"]);
      expect(stdout()).toBe("");
    });

    it("prints no terminal control or direction character of the extension's own text", async () => {
      // C0 and C1 controls, a line separator and bidirectional overrides.
      const hostile = "x\u001b[2J\u009b31m\u0007\r\u2028\u202e\u2066y";
      reviewedBy({
        ...preview,
        extension: { ...preview.extension, name: `Bundle ${hostile}` },
        sourceTrust: "community",
        code: { backend: true, web: true },
        integrations: [{ id: `ui${hostile}`, sha256: "d".repeat(64), backend: true, web: true }],
        services: [
          {
            ...previewService,
            id: `svc${hostile}`,
            hostPorts: [
              { host: 8080, container: 80, protocol: "tcp", bindAddress: `::${hostile}` },
            ],
            grants: [{ id: `grant${hostile}`, kind: "custom", risk: "host" }],
          },
        ],
        settings: [
          {
            key: `key${hostile}`,
            secret: false,
            generated: false,
            required: true,
            hasValue: false,
            targets: [],
          },
        ],
        changes: {
          grants: [{ serviceId: `svc${hostile}`, added: [`grant${hostile}`], removed: [] }],
          addedHostPorts: [`8080${hostile}`],
          addedRequiredSettings: [`key${hostile}`],
          addedIntegrations: [`ui${hostile}`],
          addedCode: { backend: false, web: false },
          trustChange: null,
          reviewRequired: true,
        },
        warnings: [`Warning text ${hostile}`],
        problems: [`Problem text ${hostile}`],
        confirmation: null,
      });
      await host("preview", "synthetic");
      expect(process.exitCode).toBe(0);
      const printed = vi.mocked(console.log).mock.calls.flat().map(String);
      // The projection's own line breaks are the only raw control characters printed.
      expect(printed.join("").replaceAll("\n", "")).not.toMatch(TERMINAL_UNSAFE);
      const dump = printed.find((line) => line.startsWith("{")) ?? "";
      expect(JSON.parse(dump).warnings).toEqual([`Warning text ${hostile}`]);
      expect(stdout()).toContain("Warning: Warning text x\\u001b[2J\\u009b31m");
      expect(stdout()).toContain("Problem: Problem text x\\u001b[2J");
      expect(stdout()).toContain("Nobody at OpenMapX has reviewed Bundle x\\u001b[2J");
      expect(stdout()).toContain("\\u202e\\u2066y");
    });
  });

  describe("install", () => {
    it.each(["synthetic", "https://example.test/extension.json?q=a%2Fb#snapshot"])(
      "checks a fresh review, then queues an install with the exact selector: %s",
      async (selector) => {
        reviewedBy(noPorts);
        hostInstall.mockResolvedValueOnce(queued);
        await host("install", selector, "--confirmation", fingerprint);
        const target = selector.startsWith("https:") ? { manifestUrl: selector } : { id: selector };
        expect(hostPreview).toHaveBeenCalledWith(target);
        expect(hostInstall).toHaveBeenCalledWith({ ...target, confirmation: fingerprint });
        expect(hostPreview.mock.invocationCallOrder[0]).toBeLessThan(
          hostInstall.mock.invocationCallOrder[0] ?? 0,
        );
        expect(stdout()).toContain("Install queued (job job-synthetic-1).");
        expect(stdout()).toContain(
          "The job still has to finish. Follow it under Admin → Activity.",
        );
        expect(process.exitCode).toBe(0);
      },
    );

    it("sends the settings it was given, a file's without its trailing newline", async () => {
      const secretFile = join(sessionDir, "relay-token");
      writeFileSync(secretFile, "SECRET_SENTINEL-value\n", { mode: 0o600 });
      reviewedBy(withSecret);
      hostInstall.mockResolvedValueOnce(queued);
      await host(
        "install",
        "synthetic",
        "--confirmation",
        fingerprint,
        "--set",
        "instanceId=maps.example.org",
        "--set-file",
        `relayToken=${secretFile}`,
      );
      expect(hostInstall).toHaveBeenCalledWith({
        id: "synthetic",
        confirmation: fingerprint,
        settings: { instanceId: "maps.example.org", relayToken: "SECRET_SENTINEL-value" },
      });
      expect(`${stdout()}${stderr()}`).not.toContain("SECRET_SENTINEL");
    });

    it("refuses an install without --confirmation before anything", async () => {
      await expect(host("install", "synthetic")).rejects.toMatchObject({
        code: "commander.missingMandatoryOptionValue",
      });
      expect(hostPreview).not.toHaveBeenCalled();
      expectNoHostChange();
    });

    it.each(["--host-port-confirmation", "--yes"])("does not know %s", async (option) => {
      await expect(
        host("install", "synthetic", "--confirmation", fingerprint, option, fingerprint),
      ).rejects.toMatchObject({ code: "commander.unknownOption" });
      expect(hostPreview).not.toHaveBeenCalled();
      expectNoHostChange();
    });

    it("refuses an install whose review lists problems, and names them", async () => {
      reviewedBy({ ...preview, problems: ["Host path /srv/x does not exist"], confirmation: null });
      await expectHostFailure(["install", "synthetic", "--confirmation", fingerprint]);
      expect(stderr()).toContain("Host path /srv/x does not exist");
      expectNoHostChange();
    });

    it("names the problems of a refused install without their terminal controls", async () => {
      reviewedBy({
        ...preview,
        problems: ["Host path \u001b]0;owned\u0007/srv/x\u202e does not exist"],
        confirmation: null,
      });
      await expectHostFailure(["install", "synthetic", "--confirmation", fingerprint]);
      expect(stderr()).toContain("Host path \\u001b]0;owned\\u0007/srv/x\\u202e does not exist");
      expect(stderr()).not.toMatch(TERMINAL_UNSAFE);
      expectNoHostChange();
    });

    it("requires a new deliberate review when a direct URL's manifest moves after the preview", async () => {
      const url = "https://example.test/extension.json";
      reviewedBy(preview, {
        ...preview,
        confirmation: "c".repeat(64),
        services: [{ ...previewService, repositoryCommit: "d".repeat(40) }],
      });
      await host("preview", url);
      vi.mocked(console.log).mockClear();
      await expectHostFailure(["install", url, "--confirmation", fingerprint]);
      expect(hostPreview).toHaveBeenCalledTimes(2);
      expectNoHostChange();
    });

    it("refuses a review that is not a complete disclosure before any change", async () => {
      const { deploymentVariables: _missing, ...incompleteRating } = rating;
      hostPreview.mockResolvedValueOnce({
        ...preview,
        services: [{ ...previewService, securityRating: incompleteRating }],
        // biome-ignore lint/suspicious/noExplicitAny: an invalid answer from the host
      } as any);
      await expectHostFailure(["install", "synthetic", "--confirmation", fingerprint]);
      expectNoHostChange();
    });
  });

  describe("update", () => {
    it("checks a fresh review of the same id, backs up on the host, then queues the update", async () => {
      reviewedBy(preview);
      hostUpdate.mockResolvedValueOnce(queued);
      await host("update", "synthetic", "--confirmation", fingerprint, "--set", "instanceId=x");
      expect(hostPreview).toHaveBeenCalledWith({ id: "synthetic" });
      expect(backups.createPreExtensionUpdateBackup).toHaveBeenCalledWith("synthetic");
      expect(hostUpdate).toHaveBeenCalledWith({
        id: "synthetic",
        confirmation: fingerprint,
        settings: { instanceId: "x" },
      });
      const backupOrder = backups.createPreExtensionUpdateBackup.mock.invocationCallOrder[0] ?? 0;
      expect(hostPreview.mock.invocationCallOrder[0]).toBeLessThan(backupOrder);
      expect(backupOrder).toBeLessThan(hostUpdate.mock.invocationCallOrder[0] ?? 0);
      expect(stdout()).toContain(`Created the backup ${BACKUP} before the update.`);
      expect(stdout()).toContain("Update queued (job job-synthetic-1).");
      expect(stdout()).toContain("The job still has to finish. Follow it under Admin → Activity.");
      expect(hostInstall).not.toHaveBeenCalled();
    });

    it("sends no settings when none were given", async () => {
      reviewedBy(noPorts);
      hostUpdate.mockResolvedValueOnce(queued);
      await host("update", "synthetic", "--confirmation", fingerprint);
      expect(hostUpdate).toHaveBeenCalledWith({ id: "synthetic", confirmation: fingerprint });
    });

    it("queues nothing when the backup fails, and names the cause inertly", async () => {
      reviewedBy(noPorts);
      backups.createPreExtensionUpdateBackup.mockRejectedValueOnce(
        new Error("Backup store is busy\u001b[31m"),
      );
      await host("update", "synthetic", "--confirmation", fingerprint);
      expect(process.exitCode).toBe(1);
      expect(stderr()).toContain(
        "The backup before the update failed, so the update was not asked for. Nothing was changed. Backup store is busy\\u001b[31m",
      );
      expect(stderr()).not.toContain("\u001b");
      expectNoHostChange();
    });

    it("refuses an update without --confirmation before anything", async () => {
      await expect(host("update", "synthetic")).rejects.toMatchObject({
        code: "commander.missingMandatoryOptionValue",
      });
      expect(hostPreview).not.toHaveBeenCalled();
      expectNoHostChange();
    });

    it("refuses a stale confirmation even if the new snapshot has no ports, before any backup", async () => {
      reviewedBy(noPorts);
      await expectHostFailure(["update", "synthetic", "--confirmation", "c".repeat(64)]);
      expectNoHostChange();
      expect(backups.createPreExtensionUpdateBackup).not.toHaveBeenCalled();
    });
  });

  describe("confirmation and settings checks", () => {
    it.each(["install", "update"])(
      "%s refuses a wrong or changed-snapshot fingerprint before a change",
      async (action) => {
        for (const supplied of ["wrong", "c".repeat(64)]) {
          reviewedBy(preview);
          vi.mocked(console.error).mockClear();
          await expectHostFailure([
            action,
            "synthetic",
            "--confirmation",
            supplied,
            "--set-file",
            `relayToken=${sessionDir}/missing`,
          ]);
          expect(stderr()).not.toContain("cannot be read");
          expect(stderr()).toMatch(/preview/);
          expect(stderr()).toMatch(/inspect|review/i);
          expect(stderr()).not.toContain(fingerprint);
        }
        expectNoHostChange();
      },
    );

    it.each(["install", "update"])(
      "%s refuses a secret given with --set before any change",
      async (action) => {
        reviewedBy(withSecret);
        await expectHostFailure([
          action,
          "synthetic",
          "--confirmation",
          fingerprint,
          "--set",
          "relayToken=SECRET_SENTINEL-value",
        ]);
        expect(stderr()).toContain(
          'Setting "relayToken" is secret; pass it with --set-file relayToken=<path>, or --set-file relayToken=- to read it from standard input',
        );
        expect(hostPreview).toHaveBeenCalledTimes(1);
        expectNoHostChange();
      },
    );

    it.each(["install", "update"])(
      "%s reads a secret from standard input with --set-file <key>=-",
      async (action) => {
        reviewedBy(withSecret);
        hostInstall.mockResolvedValueOnce(queued);
        hostUpdate.mockResolvedValueOnce(queued);
        await withStandardInput(Readable.from([Buffer.from("SECRET_SENTINEL-stdin\n")]), () =>
          host(action, "synthetic", "--confirmation", fingerprint, "--set-file", "relayToken=-"),
        );
        const sent = (action === "install" ? hostInstall : hostUpdate).mock.calls[0]?.[0];
        expect(sent).toMatchObject({ settings: { relayToken: "SECRET_SENTINEL-stdin" } });
        expect(stderr()).not.toContain("Reading relayToken");
        expect(`${stdout()}${stderr()}`).not.toContain("SECRET_SENTINEL");
      },
    );

    it("says it waits for standard input when that is a terminal", async () => {
      reviewedBy(withSecret);
      hostInstall.mockResolvedValueOnce(queued);
      const terminal = Object.assign(Readable.from([Buffer.from("SECRET_SENTINEL-tty\n")]), {
        isTTY: true,
      });
      await withStandardInput(terminal, () =>
        host("install", "synthetic", "--confirmation", fingerprint, "--set-file", "relayToken=-"),
      );
      expect(stderr()).toContain("Reading relayToken from standard input; end it with Ctrl-D.");
      expect(`${stdout()}${stderr()}`).not.toContain("SECRET_SENTINEL");
    });

    it.each(["install", "update"])(
      "%s refuses an oversized or non-regular settings file before a change",
      async (action) => {
        reviewedBy(withSecret, withSecret);
        const large = join(sessionDir, "large");
        writeFileSync(large, "x".repeat(SETTING_FILE_MAX_BYTES + 1));
        const args = [action, "synthetic", "--confirmation", fingerprint, "--set-file"];
        await expectHostFailure([...args, `relayToken=${large}`]);
        expect(stderr()).toContain(
          `The file for --set-file relayToken is larger than ${SETTING_FILE_MAX_BYTES} bytes`,
        );
        process.exitCode = 0;
        await expectHostFailure([...args, `relayToken=${sessionDir}`]);
        expect(stderr()).toContain("The file for --set-file relayToken is not a regular file");
        expect(hostPreview).toHaveBeenCalledTimes(2);
        expectNoHostChange();
      },
    );
  });

  describe("failures", () => {
    const stages = [
      ["preview", ["preview", "synthetic"], "preview"],
      ["install", ["install", "synthetic", "--confirmation", fingerprint], "preview"],
      ["install", ["install", "synthetic", "--confirmation", fingerprint], "install"],
      ["update", ["update", "synthetic", "--confirmation", fingerprint], "preview"],
      ["update", ["update", "synthetic", "--confirmation", fingerprint], "update"],
    ] as const;
    const spyFor = { preview: hostPreview, install: hostInstall, update: hostUpdate };

    it.each(stages)(
      "%s prints exactly the host's operator-facing refusal (failing at %s → %s)",
      async (_action, args, stage) => {
        if (stage !== "preview") reviewedBy(noPorts);
        spyFor[stage].mockRejectedValueOnce(
          new HostExtensionError("The extension host refused: synthetic is already installed."),
        );
        await expectHostFailure([...args]);
        expect(vi.mocked(console.error).mock.calls).toEqual([
          [
            expect.stringContaining(
              "✗ The extension host refused: synthetic is already installed.",
            ),
          ],
        ]);
      },
    );

    it.each(stages)(
      "%s keeps any other failure's text to itself (failing at %s → %s)",
      async (_action, args, stage) => {
        if (stage !== "preview") reviewedBy(noPorts);
        const failure = Object.assign(new Error("SECRET_SENTINEL docker stderr"), {
          stderr: "SECRET_SENTINEL",
        });
        spyFor[stage].mockRejectedValueOnce(failure);
        await expectHostFailure([...args]);
        expect(stderr()).toMatch(/without a confirmed result/);
        expect(stderr()).toMatch(/Admin → Activity/);
      },
    );

    it.each([
      [{}],
      [{ jobId: "" }],
      [{ jobId: "job-synthetic-1", secret: "SECRET_SENTINEL" }],
      [{ jobId: "SECRET_SENTINEL\u001b[31m" }],
      [{ jobId: 7 }],
    ])("never reports a malformed acceptance %j as a queued job", async (accepted) => {
      for (const action of ["install", "update"] as const) {
        reviewedBy(noPorts);
        // biome-ignore lint/suspicious/noExplicitAny: an invalid answer from the host
        (action === "install" ? hostInstall : hostUpdate).mockResolvedValueOnce(accepted as any);
        vi.mocked(console.error).mockClear();
        await expectHostFailure([action, "synthetic", "--confirmation", fingerprint]);
        expect(stderr()).toMatch(/without a confirmed result/);
        expect(stderr()).not.toContain("\u001b");
      }
    });
  });
});
