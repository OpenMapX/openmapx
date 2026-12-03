import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { AdminExtensionInstallPreview } from "@openmapx/core/api-admin-sdk";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerExtCommands } from "../src/commands/ext";
import { SETTING_FILE_MAX_BYTES } from "../src/lib/extension-admin";

const fingerprint = "b".repeat(64);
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
  advisoryAcknowledged: false,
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
/** Every action takes the administrator session file, as `system update` does. */
const withSession = (args: string[]) =>
  args.includes("--session-file") ? args : [...args, "--session-file", sessionFile];
/** An install or update after the review its fingerprint names, unless the case gives its own. */
const reviewed = (args: string[]) =>
  ["install", "update"].includes(args[0] ?? "") && !args.includes("--confirmation")
    ? [...args, "--confirmation", fingerprint]
    : args[0] === "remove" && !args.some((arg) => arg.endsWith("-data"))
      ? [...args, "--keep-data"]
      : args;
const run = (...args: string[]) =>
  makeProgram().parseAsync(["ext", ...withSession(reviewed(args))], { from: "user" });
const runUnreviewed = (...args: string[]) =>
  makeProgram().parseAsync(["ext", ...withSession(args)], { from: "user" });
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
function acceptedAfter(inspected: AdminExtensionInstallPreview = noPorts): void {
  fetchMock.mockResolvedValueOnce(respond(inspected));
  fetchMock.mockResolvedValueOnce(respond({ jobId: "job-synthetic-1" }, 202));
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
  it("reaches the origin system update uses: https://DOMAIN, or --api-origin, late per action", async () => {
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
  it("prints the complete inspected preview, including IPv6/protocol/commit/security/provenance/fingerprint", async () => {
    fetchMock.mockResolvedValueOnce(respond(preview));
    await run("preview", "synthetic");
    expect(request().url).toBe("https://maps.example.test/api/admin/extensions/install-preview");
    expect(JSON.parse(String(request().init.body))).toEqual({ id: "synthetic" });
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
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("states in plain words when an extension runs API or browser code or is unreviewed", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({
        ...preview,
        sourceTrust: "community",
        code: { backend: true, web: true },
        integrations: [
          {
            id: "synthetic-ui",
            sha256: "d".repeat(64),
            backend: true,
            web: true,
          },
        ],
      }),
    );
    await run("preview", "synthetic");
    expect(stdout()).toContain(
      "Integration synthetic-ui runs code in the API process with full access to this instance, its database, its credentials and its users' data.",
    );
    expect(stdout()).toContain(
      "Integration synthetic-ui runs code in every visitor's browser (and the mobile app's web view) with the page's full access to the visitor's session, account and data.",
    );
    expect(stdout()).toContain("Nobody at OpenMapX has reviewed Synthetic bundle.");

    vi.mocked(console.log).mockClear();
    fetchMock.mockResolvedValueOnce(
      respond({
        ...preview,
        sourceTrust: "verified",
        code: { backend: false, web: false },
        integrations: [
          {
            id: "synthetic-static",
            sha256: "e".repeat(64),
            backend: false,
            web: false,
          },
        ],
      }),
    );
    await run("preview", "synthetic");
    expect(stdout()).not.toContain("runs code in the API process");
    expect(stdout()).not.toContain("runs code in every visitor's browser");
    expect(stdout()).not.toContain("Nobody at OpenMapX has reviewed");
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
  it("names the integrations, code and trust change an update brings", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({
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
      }),
    );
    await run("preview", "synthetic");
    expect(stdout()).toContain(
      "Changes against the installed version: integrations: synthetic-ui; code that runs in the API; trust: verified to community",
    );
  });
  it("prints the problems instead of a confirmation when the install cannot work here", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ ...preview, problems: ["Host path /srv/x does not exist"], confirmation: null }),
    );
    await run("preview", "synthetic");
    expect(stdout()).toContain("Problem: Host path /srv/x does not exist");
    expect(stdout()).toContain("Confirmation: none, because of the problems above.");
  });
  it.each(["synthetic", "https://example.test/extension.json?q=a%2Fb#snapshot"])(
    "checks the review, then queues an install with the exact selector: %s",
    async (selector) => {
      acceptedAfter();
      await run("install", selector, "--confirmation", fingerprint);
      const body = selector.startsWith("https:") ? { manifestUrl: selector } : { id: selector };
      expect(request().url).toBe("https://maps.example.test/api/admin/extensions/install-preview");
      expect(request(1).url).toBe("https://maps.example.test/api/admin/extensions/install");
      expect(JSON.parse(String(request().init.body))).toEqual(body);
      expect(JSON.parse(String(request(1).init.body))).toEqual({
        ...body,
        confirmation: fingerprint,
      });
      expect(request(1).init.method).toBe("POST");
      expect(stdout()).toContain("Install queued (job job-synthetic-1).");
      expect(stdout()).toContain("The job still has to finish. Follow it under Admin → Activity.");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );
  it("sends the settings it was given, a file's without its trailing newline", async () => {
    const secretFile = join(sessionDir, "relay-token");
    writeFileSync(secretFile, "SECRET_SENTINEL-value\n", { mode: 0o600 });
    acceptedAfter(preview);
    await run(
      "install",
      "synthetic",
      "--confirmation",
      fingerprint,
      "--set",
      "instanceId=maps.example.org",
      "--set-file",
      `relayToken=${secretFile}`,
    );
    expect(JSON.parse(String(request(1).init.body))).toEqual({
      id: "synthetic",
      confirmation: fingerprint,
      settings: { instanceId: "maps.example.org", relayToken: "SECRET_SENTINEL-value" },
    });
    expect(`${stdout()}${stderr()}`).not.toContain("SECRET_SENTINEL");
  });
  describe("secret settings", () => {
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

    it.each([
      ["install", ["install", "synthetic", "--confirmation", fingerprint]],
      ["update", ["update", "synthetic"]],
    ])("%s refuses a secret given with --set before any write", async (_action, args) => {
      fetchMock.mockResolvedValueOnce(respond(withSecret));
      await runUnreviewed(...args, "--set", "relayToken=SECRET_SENTINEL-value");
      expect(process.exitCode).toBe(1);
      expect(stderr()).toContain(
        'Setting "relayToken" is secret; pass it with --set-file relayToken=<path>, or --set-file relayToken=- to read it from standard input',
      );
      expect(`${stdout()}${stderr()}`).not.toContain("SECRET_SENTINEL");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(request().url).toContain("/install-preview");
    });

    it("reads a secret from standard input with --set-file <key>=-", async () => {
      const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
      Object.defineProperty(process, "stdin", {
        configurable: true,
        value: Readable.from([Buffer.from("SECRET_SENTINEL-stdin\n")]),
      });
      try {
        acceptedAfter(withSecret);
        await run("install", "synthetic", "--set-file", "relayToken=-");
      } finally {
        if (stdin) Object.defineProperty(process, "stdin", stdin);
      }
      expect(JSON.parse(String(request(1).init.body))).toMatchObject({
        settings: { relayToken: "SECRET_SENTINEL-stdin" },
      });
      expect(stderr()).not.toContain("Reading relayToken");
    });

    it("says it waits for standard input when that is a terminal", async () => {
      const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
      const terminal = Object.assign(Readable.from([Buffer.from("SECRET_SENTINEL-tty\n")]), {
        isTTY: true,
      });
      Object.defineProperty(process, "stdin", { configurable: true, value: terminal });
      try {
        acceptedAfter(withSecret);
        await run("install", "synthetic", "--set-file", "relayToken=-");
      } finally {
        if (stdin) Object.defineProperty(process, "stdin", stdin);
      }
      expect(stderr()).toContain("Reading relayToken from standard input; end it with Ctrl-D.");
      expect(`${stdout()}${stderr()}`).not.toContain("SECRET_SENTINEL");
    });

    it("refuses a settings file larger than a value can be, or one that is not a file, before any request", async () => {
      const large = join(sessionDir, "large");
      writeFileSync(large, "x".repeat(SETTING_FILE_MAX_BYTES + 1));
      await run("install", "synthetic", "--set-file", `relayToken=${large}`);
      expect(process.exitCode).toBe(1);
      expect(stderr()).toContain(
        `The file for --set-file relayToken is larger than ${SETTING_FILE_MAX_BYTES} bytes`,
      );
      process.exitCode = 0;
      await run("install", "synthetic", "--set-file", `relayToken=${sessionDir}`);
      expect(process.exitCode).toBe(1);
      expect(stderr()).toContain("The file for --set-file relayToken is not a regular file");
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["Required settings are missing: instanceId", "Required settings are missing: instanceId"],
    ['Extension "synthetic" has no setting "regoin"', 'The extension has no setting "regoin"'],
    [
      'Setting "instanceId" may hold at most 8192 characters',
      'Setting "instanceId" may hold at most 8192 characters',
    ],
    [
      'Setting "instanceId": service "synthetic-service" refuses it: SECRET_SENTINEL',
      'Setting "instanceId" was refused',
    ],
  ])("names the setting a refusal of the install is about: %s", async (answer, shown) => {
    fetchMock
      .mockResolvedValueOnce(respond(preview))
      .mockResolvedValueOnce(respond({ error: answer }, 400));
    await expectFailure(["install", "synthetic"], 2);
    expect(stderr()).toContain(`HTTP 400: ${shown}`);
  });

  it.each([
    [
      "preview",
      "EXTENSION_ID_RESERVED",
      'Extension id "catalog" is reserved: /api/admin/extensions/catalog is a fixed path of the admin API',
    ],
    [
      "install",
      "EXTENSION_REPOSITORY_REJECTED",
      "Service repository https://git.test/demo was rejected: service.json: requests host path /var/run/docker.sock",
    ],
  ])("prints why %s was refused for a refusal the platform names", async (action, code, reason) => {
    fetchMock.mockResolvedValueOnce(respond({ code, error: reason }, 400));
    await expectFailure([action, "synthetic"]);
    expect(stderr()).toContain(`HTTP 400 ${code}: ${JSON.stringify(reason)}`);
  });

  it("prints the reason a target field refuses a setting with, and escapes it for the terminal", async () => {
    const reason =
      'Setting "instanceId": service "synthetic-service" refuses it: "INSTANCE_ID" must match \u001b[31m^[a-z]+$';
    fetchMock
      .mockResolvedValueOnce(respond(preview))
      .mockResolvedValueOnce(respond({ code: "INVALID_EXTENSION_SETTING", error: reason }, 400));
    await expectFailure(["install", "synthetic", "--set", "instanceId=X"], 2);
    expect(stderr()).toContain(`HTTP 400 INVALID_EXTENSION_SETTING: ${JSON.stringify(reason)}`);
    expect(stderr()).not.toContain("\u001b");
  });

  it("keeps the text of a refusal with a code it does not know to itself", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ code: "SOMETHING_ELSE", error: "SECRET_SENTINEL" }, 400),
    );
    await expectFailure(["preview", "synthetic"]);
    expect(stderr()).toContain("HTTP 400: Extension request rejected");
  });

  it("refuses an install without --confirmation before any request", async () => {
    const program = makeProgram();
    await expect(
      program.parseAsync(["ext", ...withSession(["install", "synthetic"])], { from: "user" }),
    ).rejects.toMatchObject({ code: "commander.missingMandatoryOptionValue" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("no longer knows --host-port-confirmation", async () => {
    const program = makeProgram();
    await expect(
      program.parseAsync(
        [
          "ext",
          ...withSession([
            "install",
            "synthetic",
            "--confirmation",
            fingerprint,
            "--host-port-confirmation",
            fingerprint,
          ]),
        ],
        { from: "user" },
      ),
    ).rejects.toMatchObject({ code: "commander.unknownOption" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(["install", "update"])(
    "%s refuses a wrong or changed-snapshot fingerprint before a write",
    async (action) => {
      for (const supplied of ["wrong", "c".repeat(64)]) {
        fetchMock.mockReset().mockResolvedValueOnce(respond(preview));
        vi.mocked(console.error).mockClear();
        await expectFailure([action, "synthetic", "--confirmation", supplied]);
        expect(stderr()).toMatch(/preview/);
        expect(stderr()).toMatch(/inspect|review/i);
        expect(stderr()).not.toContain(fingerprint);
      }
    },
  );
  it("refuses an install whose review lists problems, and names them", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ ...preview, problems: ["Host path /srv/x does not exist"], confirmation: null }),
    );
    await expectFailure(["install", "synthetic", "--confirmation", fingerprint]);
    expect(stderr()).toContain("Host path /srv/x does not exist");
  });
  it("sends an update with a confirmation it checked against a fresh review", async () => {
    acceptedAfter(preview);
    await run("update", "synthetic", "--confirmation", fingerprint, "--set", "instanceId=x");
    expect(request().url).toBe("https://maps.example.test/api/admin/extensions/install-preview");
    expect(JSON.parse(String(request(1).init.body))).toEqual({
      confirmation: fingerprint,
      settings: { instanceId: "x" },
    });
    expect(stdout()).toContain("Update queued (job job-synthetic-1).");
  });
  it("does not offer a --yes host-port bypass", async () => {
    const program = makeProgram();
    await expect(
      program.parseAsync(["ext", ...withSession(reviewed(["install", "synthetic", "--yes"]))], {
        from: "user",
      }),
    ).rejects.toMatchObject({ code: "commander.unknownOption", exitCode: 1 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("requires new deliberate review when a direct URL's manifest moves after explicit preview", async () => {
    const url = "https://example.test/extension.json";
    fetchMock.mockResolvedValueOnce(respond(preview));
    await run("preview", url);
    vi.mocked(console.log).mockClear();
    fetchMock.mockResolvedValueOnce(
      respond({
        ...preview,
        confirmation: "c".repeat(64),
        services: [{ ...previewService, repositoryCommit: "d".repeat(40) }],
      }),
    );
    await expectFailure(["install", url, "--confirmation", fingerprint], 2);
  });
  it("queues an update without a review, with a bodyless optional body and exactly one path encoding", async () => {
    fetchMock.mockResolvedValueOnce(respond({ jobId: "job-synthetic-1" }, 202));
    await runUnreviewed("update", "space % / ? # 雪");
    expect(request().url).toBe(
      "https://maps.example.test/api/admin/extensions/space%20%25%20%2F%20%3F%20%23%20%E9%9B%AA/update",
    );
    expect(request().init.method).toBe("POST");
    expect(request().init.body).toBeUndefined();
    expect(new Headers(request().init.headers).has("content-type")).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stdout()).toContain("Update queued (job job-synthetic-1).");
    expect(stdout()).toContain("The job still has to finish. Follow it under Admin → Activity.");
  });
  it("removes keeping the data, with a single encoded ID and a validated queued ID", async () => {
    fetchMock.mockResolvedValueOnce(respond({ jobId: "job-synthetic-1" }, 202));
    await run("remove", "space % / ? # 雪");
    expect(request().url).toBe(
      "https://maps.example.test/api/admin/extensions/space%20%25%20%2F%20%3F%20%23%20%E9%9B%AA",
    );
    expect(request().init.method).toBe("DELETE");
    expect(JSON.parse(String(request().init.body))).toEqual({ data: "keep" });
    expect(new Headers(request().init.headers).get("content-type")).toBe("application/json");
    expect(stdout()).toContain("Remove queued (job job-synthetic-1).");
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
  it("refuses stale supplied confirmation even if the new snapshot has no ports", async () => {
    fetchMock.mockResolvedValueOnce(respond(noPorts));
    await expectFailure(["update", "synthetic", "--confirmation", "c".repeat(64)]);
  });
  it.each(["browse", "list", "preview", "install", "update", "remove"])(
    "%s sends the administrator session without browser credentials on every request",
    async (action) => {
      if (action === "browse")
        fetchMock.mockResolvedValueOnce(
          respond({ entries: [], total: 0, revocationDataStale: false, ...catalogStatus }),
        );
      else if (action === "preview") fetchMock.mockResolvedValueOnce(respond(preview));
      else if (["install", "update"].includes(action)) acceptedAfter();
      else if (action === "remove")
        fetchMock.mockResolvedValueOnce(respond({ jobId: "job-synthetic-1" }, 202));
      await run(action, ...(["browse", "list"].includes(action) ? [] : ["synthetic"]));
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
  it("retains the invocation origin, session and selector across preview while another action runs", async () => {
    vi.stubEnv("DOMAIN", "first.test");
    let release!: (response: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const install = run("install", "synthetic");
    vi.stubEnv("DOMAIN", "second.test");
    await run(
      "list",
      "--session-file",
      writeSession("second", "better-auth.session_token=second-session"),
    );
    fetchMock.mockResolvedValueOnce(respond({ jobId: "job-synthetic-1" }, 202));
    release(respond(noPorts));
    await install;
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://first.test/api/admin/extensions/install-preview",
      "https://second.test/api/admin/extensions/installed",
      "https://first.test/api/admin/extensions/install",
    ]);
    expect(JSON.parse(String(request(2).init.body))).toEqual({
      id: "synthetic",
      confirmation: fingerprint,
    });
    expect(new Headers(request(2).init.headers).get("cookie")).toBe(COOKIE);
    expect(new Headers(request(2).init.headers).get("origin")).toBe("https://first.test");
    expect(new Headers(request(1).init.headers).get("cookie")).toBe(
      "better-auth.session_token=second-session",
    );
  });
});

describe("safe finite CLI failures without retry", () => {
  it.each([400, 401, 403, 404, 413, 415, 500])(
    "declared preview HTTP %s is safe and cannot enqueue",
    async (status) => {
      fetchMock.mockResolvedValueOnce(
        respond({ error: "SECRET_SENTINEL https://private.test/token" }, status),
      );
      await expectFailure(["install", "synthetic"]);
      expect(stderr()).toContain(`HTTP ${status}`);
    },
  );
  it.each(["browse", "list", "preview", "install", "update", "remove"])(
    "all %s failures exit nonzero on safe stderr",
    async (action) => {
      fetchMock.mockResolvedValueOnce(respond({ error: "SECRET_SENTINEL" }, 403));
      await expectFailure([action, ...(["browse", "list"].includes(action) ? [] : ["synthetic"])]);
    },
  );
  it.each(["install", "update"])(
    "%s write rejection is reported once after successful preview",
    async (action) => {
      fetchMock
        .mockResolvedValueOnce(respond(noPorts))
        .mockResolvedValueOnce(respond({ error: "SECRET_SENTINEL critical advisory" }, 400));
      await expectFailure([action, "synthetic"], 2);
      expect(stderr()).toContain("HTTP 400");
    },
  );
  it("preview reports declared 429 Retry-After safely and never retries", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ error: "SECRET_SENTINEL", retryAfter: 30 }, 429, { "Retry-After": "30" }),
    );
    await expectFailure(["preview", "synthetic"], 1);
    expect(stderr()).toContain("429");
    expect(stderr()).toContain("30");
    expect(stderr()).toMatch(/Retry-After/);
    expect(stderr()).toContain("No automatic retry was made.");
  });
  it.each(["install", "update", "remove"])(
    "%s honours 429 Retry-After once (capped at 60s) and stops safely if the retry is also 429",
    async (action) => {
      vi.useFakeTimers();
      try {
        if (["install", "update"].includes(action))
          fetchMock.mockResolvedValueOnce(respond(noPorts));
        fetchMock
          .mockResolvedValueOnce(
            respond({ error: "SECRET_SENTINEL", retryAfter: 120 }, 429, { "Retry-After": "120" }),
          )
          .mockResolvedValueOnce(respond({ jobId: "job-retry-1" }, 202));
        const okRun = run(action, "synthetic");
        await vi.advanceTimersByTimeAsync(60_000);
        await okRun;
        expect(process.exitCode).toBe(0);
        expect(stdout()).toContain("job-retry-1");
        expect(fetchMock).toHaveBeenCalledTimes(["install", "update"].includes(action) ? 3 : 2);

        fetchMock.mockClear();
        vi.mocked(console.log).mockClear();
        vi.mocked(console.error).mockClear();
        if (["install", "update"].includes(action))
          fetchMock.mockResolvedValueOnce(respond(noPorts));
        fetchMock
          .mockResolvedValueOnce(
            respond({ error: "SECRET_SENTINEL", retryAfter: 10 }, 429, { "Retry-After": "10" }),
          )
          .mockResolvedValueOnce(
            respond({ error: "SECRET_SENTINEL", retryAfter: 30 }, 429, { "Retry-After": "30" }),
          );
        const failRun = expectFailure(
          [action, "synthetic"],
          ["install", "update"].includes(action) ? 3 : 2,
        );
        await vi.advanceTimersByTimeAsync(10_000);
        await failRun;
        expect(stderr()).toContain("429");
        expect(stderr()).toContain("30");
        expect(stderr()).toMatch(/Retry-After/);
        expect(stderr()).toContain("One automatic retry was made.");
        expect(stderr()).not.toContain("No automatic retry was made.");
      } finally {
        vi.useRealTimers();
      }
    },
  );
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
  it.each([
    [200, { jobId: "job-synthetic-1" }],
    [202, {}],
    [202, { jobId: "" }],
    [202, { jobId: "job-synthetic-1", secret: "SECRET_SENTINEL" }],
  ])("rejects invalid queued acceptance %s %j", async (status, data) => {
    fetchMock.mockResolvedValueOnce(respond(data, status));
    await expectFailure(["remove", "synthetic"]);
  });
  it.each(["install", "update"])(
    "%s never reports malformed acceptance as a queued job",
    async (action) => {
      fetchMock
        .mockResolvedValueOnce(respond(noPorts))
        .mockResolvedValueOnce(respond({ jobId: "job-synthetic-1" }, 200));
      await expectFailure([action, "synthetic"], 2);
    },
  );
  it("rejects incomplete preview disclosure before any install write", async () => {
    const { deploymentVariables: _missing, ...incompleteRating } = rating;
    fetchMock.mockResolvedValueOnce(
      respond({
        ...preview,
        services: [{ ...previewService, securityRating: incompleteRating }],
      }),
    );
    await expectFailure(["install", "synthetic", "--confirmation", fingerprint]);
  });
  it("stops at preview 429 after explicit inspection without retrying or spending a write", async () => {
    fetchMock.mockResolvedValueOnce(respond(preview));
    await run("preview", "synthetic");
    vi.mocked(console.log).mockClear();
    fetchMock.mockResolvedValueOnce(
      respond({ error: "SECRET_SENTINEL", retryAfter: 30 }, 429, { "Retry-After": "30" }),
    );
    await expectFailure(["install", "synthetic", "--confirmation", fingerprint], 2);
    expect(request(1).url).toBe("https://maps.example.test/api/admin/extensions/install-preview");
    expect(stderr()).toContain("Retry-After (30s)");
  });
  it("does not reflect a malformed Retry-After header", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ error: "SECRET_SENTINEL", retryAfter: 30 }, 429, {
        "Retry-After": "SECRET_SENTINEL",
      }),
    );
    await expectFailure(["remove", "synthetic"]);
  });
  it("does not expose fetch exceptions or the session cookie", async () => {
    sessionFile = writeSession("sentinel", "better-auth.session_token=SECRET_SENTINEL");
    fetchMock.mockRejectedValueOnce(new Error("SECRET_SENTINEL private path"));
    await expectFailure(["remove", "synthetic"]);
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
    ["browse", 30_000, false],
    ["list", 30_000, false],
    ["preview", 180_000, false],
    ["install", 180_000, false],
    ["install", 180_000, true],
    ["update", 180_000, true],
    ["remove", 180_000, false],
  ] as const)(
    "%s uses the finite %sms deadline through stalled response bodies (write=%s)",
    async (action, deadline, write) => {
      vi.useFakeTimers();
      const cancel = vi.fn();
      if (write) fetchMock.mockResolvedValueOnce(respond(noPorts));
      fetchMock.mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"SECRET_SENTINEL":'));
            },
            cancel,
          }),
          {
            status: write || action === "remove" ? 202 : 200,
            headers: { "content-type": "application/json" },
          },
        ),
      );
      let settled = false;
      let rejected: unknown;
      const pending = run(
        action,
        ...(["browse", "list"].includes(action) ? [] : ["synthetic"]),
      ).then(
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
      expect(fetchMock).toHaveBeenCalledTimes(write ? 2 : 1);
      expect(request(write ? 1 : 0).init.signal?.aborted).toBe(true);
    },
  );
});
