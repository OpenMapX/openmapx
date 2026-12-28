import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdminExtensionInstallPreview } from "@openmapx/core/api-contracts";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerExtCommands } from "../src/commands/ext";
import { requireReviewedConfirmation, SettingsInputError } from "../src/lib/extension-admin";

const transport = vi.hoisted(() => {
  class HostExtensionError extends Error {}
  return {
    HostExtensionError,
    previewHostExtension: vi.fn(),
  };
});
vi.mock("../src/lib/extension-host", () => transport);
const execute = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/extension-execution", () => ({
  executeExtensionChange: execute,
  ExtensionChangeError: class extends Error {},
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
  incompatible: false,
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
function reviewedBy(...reviews: AdminExtensionInstallPreview[]): void {
  for (const review of reviews) hostPreview.mockResolvedValueOnce(structuredClone(review));
}
function expectNoHostChange(): void {
  expect(execute).not.toHaveBeenCalled();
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
  // An unexpected host call fails with text that must never be printed.
  for (const spy of [hostPreview, execute])
    spy.mockReset().mockRejectedValue(new Error("SECRET_SENTINEL unexpected host call"));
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
      execute.mockResolvedValueOnce(undefined);
      await host(...args);
      expect(process.exitCode).toBe(0);
      expect(hostPreview).toHaveBeenCalledTimes(action === "preview" ? 1 : 0);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("preview", () => {
    it("reviews and installs with the same optional services skipped", async () => {
      const flags = ["--skip-service", "one", "--skip-service", "two"];
      hostPreview.mockResolvedValueOnce({
        ...preview,
        services: ["one", "two", "three"].map((id) => ({ ...previewService, id, optional: true })),
        optionalServicesToStart: ["three"],
      });
      await host("preview", "synthetic", ...flags);
      expect(hostPreview).toHaveBeenCalledWith({ id: "synthetic" }, ["one", "two"]);
      expect(stdout()).toContain("Optional services to start: three");
      execute.mockResolvedValueOnce(undefined);
      await host("install", "synthetic", "--confirmation", fingerprint, ...flags);
      expect(execute).toHaveBeenCalledWith(
        {
          action: "install",
          id: "synthetic",
          confirmation: fingerprint,
          skipService: ["one", "two"],
        },
        expect.any(AbortSignal),
      );
    });

    it("prints the complete inspected review, including IPv6/protocol/commit/security/provenance/fingerprint", async () => {
      reviewedBy(preview);
      await host("preview", "synthetic");
      expect(hostPreview).toHaveBeenCalledWith({ id: "synthetic" }, undefined);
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
      expect(hostPreview).toHaveBeenCalledWith({ manifestUrl: url }, undefined);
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

  it("says why a setting was refused, inert for the terminal, and that nothing changed", async () => {
    execute.mockRejectedValueOnce(
      new SettingsInputError('This extension has no setting "zo\u001b[31mne"'),
    );
    await host("install", "synthetic", "--confirmation", fingerprint, "--set", "zone=eu");
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain(
      'This extension has no setting "zo\\u001b[31mne". Nothing was changed.',
    );
    expect(stderr()).not.toContain("ext recover");
  });

  it("asks for the ID when an update names a manifest URL", async () => {
    await host("update", "https://example.test/extension.json", "--confirmation", fingerprint);
    expect(process.exitCode).toBe(1);
    expect(stderr()).toMatch(/ID.*manifest URL it was installed from/);
    expectNoHostChange();
  });

  it("asks to review the same extension ID again when an update changed after its review", async () => {
    execute.mockImplementationOnce(async ({ confirmation }) =>
      requireReviewedConfirmation({ ...preview, confirmation: "c".repeat(64) }, confirmation),
    );
    await host("update", "synthetic", "--confirmation", fingerprint);
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("no longer matches the current review");
    expect(stderr()).toContain("For an update, preview the same extension ID.");
  });

  it.each(["install", "update"])("passes the exact review and settings to %s", async (action) => {
    execute.mockResolvedValueOnce(undefined);
    await host(
      action,
      "synthetic",
      "--confirmation",
      fingerprint,
      "--set",
      "a=b",
      "--set-file",
      "token=-",
    );
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      { action, id: "synthetic", confirmation: fingerprint, set: ["a=b"], setFile: ["token=-"] },
      expect.any(AbortSignal),
    );
  });
});
