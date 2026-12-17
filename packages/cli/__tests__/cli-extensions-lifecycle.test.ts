import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoPaths, services } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The reads and the pre-release choice still go through the API.
const sdk = vi.hoisted(() => ({
  setAdminExtensionPrereleases: vi.fn(),
  listAdminInstalledExtensions: vi.fn(),
  listAdminExtensionCatalog: vi.fn(),
  listAdminRetainedExtensions: vi.fn(),
}));
vi.mock("@openmapx/core/api-admin-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core/api-admin-sdk")>()),
  ...sdk,
}));
const hostTransport = vi.hoisted(() => ({
  HostExtensionError: class HostExtensionError extends Error {},
  previewHostExtension: vi.fn(),
  executeExtensionChange: vi.fn(),
}));
vi.mock("../src/lib/extension-host", () => hostTransport);
vi.mock("../src/lib/agent-integrations", async (original) => ({
  ...(await original<typeof import("../src/lib/agent-integrations")>()),
  runsInAgent: vi.fn(() => false),
}));

const terminal = vi.hoisted(() => ({ answer: "", questions: [] as string[] }));
vi.mock("node:readline/promises", () => ({
  createInterface: () => ({
    question: async (question: string) => {
      terminal.questions.push(question);
      return terminal.answer;
    },
    close: () => {},
  }),
}));

import { registerExtCommands } from "../src/commands/ext";
import { runsInAgent } from "../src/lib/agent-integrations";

const {
  setAdminExtensionPrereleases,
  listAdminInstalledExtensions,
  listAdminExtensionCatalog,
  listAdminRetainedExtensions,
} = sdk;
const { executeExtensionChange, HostExtensionError } = hostTransport;

let sessionDir: string;
let sessionFile: string;
let savedExitCode: typeof process.exitCode;
let savedIsTTY: boolean | undefined;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function makeProgram(): Command {
  const program = new Command()
    .exitOverride()
    .configureOutput({ writeErr: (message) => console.error(message) });
  registerExtCommands(program);
  return program;
}
/** Runs an API command line as an operator types it, with the administrator session file. */
async function run(args: string[]): Promise<void> {
  await makeProgram().parseAsync([...args, "--session-file", sessionFile], { from: "user" });
}
/** Runs a host command line: no session, origin or HTTP request is involved. */
async function host(args: string[]): Promise<void> {
  await makeProgram().parseAsync(args, { from: "user" });
}
const stdout = () => vi.mocked(console.log).mock.calls.flat().join("\n");
const stderr = () => vi.mocked(console.error).mock.calls.flat().join("\n");
function setTerminal(isTTY: boolean): void {
  Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
}

vi.mock("../src/lib/extension-execution", () => ({
  ...hostTransport,
  ExtensionChangeError: class extends Error {},
}));
const actions = [
  ...["enable", "disable", "remove", "recover"].map(
    (action) => [action, ["ext", action, "maps"], { action, id: "maps" }] as const,
  ),
  [
    "disable offline",
    ["ext", "disable", "maps", "--offline"],
    { action: "disable", id: "maps", offline: true },
  ],
  [
    "disable dependents",
    ["ext", "disable", "maps", "--deselect", "one", "--deselect", "two"],
    { action: "disable", id: "maps", deselect: ["one", "two"] },
  ],
  [
    "settings",
    ["ext", "settings", "maps", "--set", "zone=eu", "--set-file", "token=-"],
    { action: "settings", id: "maps", set: ["zone=eu"], setFile: ["token=-"] },
  ],
  ["purge", ["ext", "purge", "maps", "--yes"], { action: "purge", id: "maps", confirmed: true }],
] as const;
beforeEach(() => {
  savedExitCode = process.exitCode;
  process.exitCode = 0;
  savedIsTTY = process.stdin.isTTY;
  setTerminal(false);
  sessionDir = mkdtempSync(join(tmpdir(), "openmapx-cli-lifecycle-"));
  sessionFile = join(sessionDir, "admin-session");
  writeFileSync(sessionFile, "better-auth.session_token=synthetic.signature", { mode: 0o600 });
  chmodSync(sessionFile, 0o600);
  vi.stubEnv("DOMAIN", "maps.example.test");
  fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error("SECRET_SENTINEL fetch"));
  vi.stubGlobal("fetch", fetchMock);
  for (const fn of Object.values(sdk)) fn.mockReset();
  setAdminExtensionPrereleases.mockResolvedValue({
    status: 200,
    data: { ok: true },
    headers: new Headers(),
  });
  executeExtensionChange.mockReset().mockResolvedValue(undefined);

  terminal.questions = [];
  terminal.answer = "";
  vi.mocked(runsInAgent).mockReset().mockReturnValue(false);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit:${code ?? 0}`);
  });
});
afterEach(() => {
  rmSync(sessionDir, { recursive: true, force: true });
  process.exitCode = savedExitCode;
  setTerminal(savedIsTTY ?? false);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("extension commands on the host", () => {
  it.each(actions)(
    "%s runs under command cancellation and waits for completion",
    async (_label, args, input) => {
      await host([...args]);
      expect(executeExtensionChange).toHaveBeenCalledExactlyOnceWith(
        input,
        expect.any(AbortSignal),
      );
      expect(stdout()).toMatch(/complete|Restart the API/);
      expect(stderr()).toBe("");
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
  it.each(["--remove-data", "--keep-data"])("rejects obsolete remove option %s", async (option) => {
    await expect(host(["ext", "remove", "maps", option])).rejects.toMatchObject({
      code: "commander.unknownOption",
    });
    expect(executeExtensionChange).not.toHaveBeenCalled();
  });
  it.each(actions)(
    "%s knows no session, origin, advisory acknowledgement or HTTP option",
    async (_label, args) => {
      for (const extra of [
        ["--session-file", sessionFile],
        ["--api-origin", "https://maps.example.test"],
        ["--allow-loopback-http"],
        ["--acknowledge-advisory", "a".repeat(64)],
      ]) {
        await expect(host([...args, ...extra])).rejects.toMatchObject({
          code: "commander.unknownOption",
        });
      }
      expect(executeExtensionChange).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  describe("inside the operations agent", () => {
    beforeEach(() => {
      vi.mocked(runsInAgent).mockReturnValue(true);
      setTerminal(true);
      terminal.answer = "yes";
    });

    it.each([
      ["ext enable", ["ext", "enable", "maps"]],
      ["ext disable", ["ext", "disable", "maps"]],
      ["ext disable", ["ext", "disable", "maps", "--offline"]],
      ["ext remove", ["ext", "remove", "maps"]],
      ["ext purge", ["ext", "purge", "maps"]],
    ])("%s refuses before it asks, disables offline or calls the host", async (command, args) => {
      await expect(host(args)).rejects.toThrow("exit:1");
      expect(stderr()).toContain(
        `openmapx ${command} runs on the host only, never in the operations agent.`,
      );
      expect(stderr()).not.toContain("Choose --keep-data");
      expect(terminal.questions).toEqual([]);

      expect(executeExtensionChange).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("never prompts for a data deletion without a terminal and says how to confirm it", async () => {
    await host(["ext", "purge", "maps"]);
    expect(executeExtensionChange).not.toHaveBeenCalled();
    expect(terminal.questions).toEqual([]);
    expect(stderr()).toContain(
      "This deletes data and cannot be undone. Re-run with --yes to confirm.",
    );
    expect(process.exitCode).toBe(1);
  });

  it("asks at a terminal and purges only after yes", async () => {
    setTerminal(true);
    terminal.answer = "n";
    await host(["ext", "purge", "maps"]);
    expect(executeExtensionChange).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    terminal.answer = "yes";
    await host(["ext", "purge", "maps"]);
    expect(executeExtensionChange).toHaveBeenCalledExactlyOnceWith(
      { action: "purge", id: "maps", confirmed: true },
      expect.any(AbortSignal),
    );
    expect(terminal.questions).toEqual(Array(2).fill("Delete the kept data of maps? [y/N] "));
  });
  it.each(actions)(
    "%s prints exactly the transport's local refusal",
    async (_label, args, _request) => {
      executeExtensionChange.mockRejectedValueOnce(
        new HostExtensionError("This extension is not installed."),
      );
      await host([...args]);
      expect(vi.mocked(console.error).mock.calls).toEqual([
        [expect.stringContaining("✗ This extension is not installed.")],
      ]);
      expect(stdout()).not.toMatch(/queued/);
      expect(process.exitCode).toBe(1);
    },
  );

  it("explains a busy backup lock without printing untrusted holder text", async () => {
    const lock = services.backupStoreLockPath(repoPaths().infraDir);
    executeExtensionChange.mockRejectedValueOnce(
      new services.LockBusyError(lock, undefined, "SECRET_SENTINEL"),
    );
    await host(["ext", "recover", "maps"]);
    expect(process.exitCode).toBe(1);
    expect(stderr()).toContain("openmapx control status");
    expect(stderr()).toContain("Only if you have verified that the holder is gone");
    expect(stderr()).toContain("openmapx control clear --lock backups");
    expect(stderr()).not.toContain("SECRET_SENTINEL");
  });

  it.each(actions)("%s keeps any other failure's text to itself", async (_label, args) => {
    executeExtensionChange.mockRejectedValueOnce(
      Object.assign(new Error("SECRET_SENTINEL \u001b[31mdocker stderr"), {
        stderr: "SECRET_SENTINEL",
      }),
    );
    await host([...args]);
    expect(stderr()).toMatch(/without a confirmed result/);
    expect(stderr()).toMatch(/ext recover/);
    expect(`${stdout()}${stderr()}`).not.toContain("SECRET_SENTINEL");
    expect(`${stdout()}${stderr()}`).not.toContain("\u001b");
    expect(stdout()).not.toMatch(/queued/);
    expect(process.exitCode).toBe(1);
  });
});

describe("the API commands that remain", () => {
  it("saves the pre-release choice", async () => {
    await run(["extensions", "prereleases", "maps", "on"]);
    expect(setAdminExtensionPrereleases).toHaveBeenCalledWith(
      "maps",
      { show: true },
      expect.anything(),
    );
    await run(["extensions", "prereleases", "maps", "off"]);
    expect(setAdminExtensionPrereleases).toHaveBeenLastCalledWith(
      "maps",
      { show: false },
      expect.anything(),
    );
    setAdminExtensionPrereleases.mockClear();
    await run(["extensions", "prereleases", "maps", "maybe"]);
    expect(setAdminExtensionPrereleases).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("lists the state of each installed extension", async () => {
    const row = {
      name: "X",
      sourceTrust: "community",
      installedVersion: "1",
      components: [],
      hasUpdate: false,
      latestVersion: null,
    };
    listAdminInstalledExtensions.mockResolvedValue({
      status: 200,
      headers: new Headers(),
      data: {
        extensions: [
          { ...row, id: "on", enabled: true, disabledReason: null, advisoryKey: null },
          {
            ...row,
            id: "on-adv",
            enabled: true,
            disabledReason: null,
            advisoryKey: "a".repeat(64),
          },
          { ...row, id: "off", enabled: false, disabledReason: "admin", advisoryKey: null },
          {
            ...row,
            id: "adv",
            enabled: false,
            disabledReason: "admin",
            advisoryKey: "c".repeat(64),
          },
          {
            ...row,
            id: "old",
            enabled: false,
            disabledReason: "incompatible",
            advisoryKey: null,
          },
        ],
      },
    });
    await run(["extensions", "list"]);
    const rows = stdout().split("\n");
    const state = (id: string) => rows.find((line) => line.startsWith(`${id} `)) ?? "";
    expect(state("on")).toMatch(/\benabled\s/);
    expect(state("on-adv")).toContain("enabled (advisory)");
    expect(state("off")).toMatch(/\bdisabled\s/);
    expect(state("adv")).toContain("disabled (advisory)");
    expect(state("old")).toContain("disabled (incompatible)");
    expect(stdout()).not.toContain("acknowledged");
  });

  it("marks a pre-release, revoked status and stale revocation data in the catalogue", async () => {
    listAdminExtensionCatalog.mockResolvedValue({
      status: 200,
      headers: new Headers(),
      data: {
        revocationDataStale: true,
        entries: [
          {
            id: "maps",
            name: "Maps",
            version: "2.0.0-beta.1",
            prerelease: true,
            trust: "verified",
            status: "verified",
            components: { services: 0, integrations: 1 },
            installed: false,
            hasUpdate: false,
          },
          {
            id: "bad",
            name: "Bad",
            version: "1.0.0",
            prerelease: false,
            trust: "community",
            status: "revoked",
            components: { services: 0, integrations: 1 },
            installed: false,
            hasUpdate: false,
          },
        ],
      },
    });
    await run(["extensions", "browse"]);
    expect(stdout()).toContain("2.0.0-beta.1 (pre-release)");
    expect(stdout()).toContain("revoked");
    expect(stdout()).toContain("revocation data is stale");
  });

  it("lists kept data from uninstalled extensions", async () => {
    listAdminRetainedExtensions.mockResolvedValueOnce({
      status: 200,
      headers: new Headers(),
      data: { retained: [{ extensionId: "old-ext" }, { extensionId: "other-ext" }] },
    });
    await run(["extensions", "retained"]);
    expect(stdout()).toContain("old-ext");
    expect(stdout()).toContain("other-ext");
    expect(process.exitCode).toBe(0);

    vi.mocked(console.log).mockClear();
    listAdminRetainedExtensions.mockResolvedValueOnce({
      status: 200,
      headers: new Headers(),
      data: { retained: [] },
    });
    await run(["extensions", "retained"]);
    expect(stdout()).toContain("(no kept data from uninstalled extensions)");
  });
});
