import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
// Enable, disable, remove and purge go through the host transport only: its
// one error class carries the only message of a refusal the CLI may print.
const hostTransport = vi.hoisted(() => ({
  HostExtensionError: class HostExtensionError extends Error {},
  previewHostExtension: vi.fn(),
  installHostExtension: vi.fn(),
  updateHostExtension: vi.fn(),
  changeHostExtension: vi.fn(),
}));
vi.mock("../src/lib/extension-host", () => hostTransport);
const offlineDisable = vi.hoisted(() => vi.fn(async () => 0));
vi.mock("../src/commands/extensions-offline", () => ({ disableExtensionOffline: offlineDisable }));
vi.mock("../src/commands/backup", () => ({ createPreExtensionUpdateBackup: vi.fn() }));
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
const { changeHostExtension, HostExtensionError } = hostTransport;

const JOB = "0193e4a0-0000-7000-8001-000000000001";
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

/** Each command line, the host request it sends and the words of its acceptance. */
const actions = [
  ["enable", ["ext", "enable", "maps"], { action: "enable", target: { id: "maps" } }, "Enable"],
  ["disable", ["ext", "disable", "maps"], { action: "disable", target: { id: "maps" } }, "Disable"],
  [
    "remove --keep-data",
    ["ext", "remove", "maps", "--keep-data"],
    { action: "remove", target: { id: "maps", data: "keep" } },
    "Remove",
  ],
  [
    "remove --remove-data --yes",
    ["ext", "remove", "maps", "--remove-data", "--yes"],
    { action: "remove", target: { id: "maps", data: "remove" } },
    "Remove",
  ],
  [
    "purge --yes",
    ["ext", "purge", "maps", "--yes"],
    { action: "purge", target: { id: "maps" } },
    "Data removal",
  ],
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
  changeHostExtension.mockReset().mockResolvedValue({ jobId: JOB });
  offlineDisable.mockClear();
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

describe("enable, disable, remove and purge on the host", () => {
  it.each(actions)(
    "%s queues the change through the host transport and says the job must still finish",
    async (_label, args, request, words) => {
      await host([...args]);
      expect(changeHostExtension).toHaveBeenCalledTimes(1);
      expect(changeHostExtension).toHaveBeenCalledWith(request);
      expect(stdout()).toContain(`${words} queued (job ${JOB}).`);
      expect(stdout()).toContain("The job still has to finish. Follow it under Admin → Activity.");
      expect(stderr()).toBe("");
      expect(process.exitCode).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(offlineDisable).not.toHaveBeenCalled();
    },
  );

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
      expect(changeHostExtension).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("disables offline only with --offline, without the transport", async () => {
    await host(["ext", "disable", "maps", "--offline"]);
    expect(offlineDisable).toHaveBeenCalledWith("maps");
    expect(changeHostExtension).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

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
      ["ext remove", ["ext", "remove", "maps", "--keep-data"]],
      ["ext remove", ["ext", "remove", "maps", "--remove-data"]],
      ["ext remove", ["ext", "remove", "maps"]],
      ["ext purge", ["ext", "purge", "maps"]],
    ])("%s refuses before it asks, disables offline or calls the host", async (command, args) => {
      await expect(host(args)).rejects.toThrow("exit:1");
      expect(stderr()).toContain(
        `openmapx ${command} runs on the host only, never in the operations agent.`,
      );
      expect(stderr()).not.toContain("Choose --keep-data");
      expect(terminal.questions).toEqual([]);
      expect(offlineDisable).not.toHaveBeenCalled();
      expect(changeHostExtension).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("refuses to remove without a data choice and sends nothing", async () => {
    await host(["ext", "remove", "maps"]);
    expect(changeHostExtension).not.toHaveBeenCalled();
    expect(stderr()).toContain("Choose --keep-data or --remove-data.");
    expect(process.exitCode).toBe(1);
  });

  it("refuses both data choices at once and sends nothing", async () => {
    await host(["ext", "remove", "maps", "--keep-data", "--remove-data", "--yes"]);
    expect(changeHostExtension).not.toHaveBeenCalled();
    expect(stderr()).toContain("Choose --keep-data or --remove-data.");
    expect(process.exitCode).toBe(1);
  });

  it("keeps the data without a confirmation", async () => {
    setTerminal(true);
    await host(["ext", "remove", "maps", "--keep-data"]);
    expect(terminal.questions).toEqual([]);
    expect(changeHostExtension).toHaveBeenCalledTimes(1);
  });

  it("never prompts for a data deletion without a terminal and says how to confirm it", async () => {
    await host(["ext", "remove", "maps", "--remove-data"]);
    await host(["ext", "purge", "maps"]);
    expect(changeHostExtension).not.toHaveBeenCalled();
    expect(terminal.questions).toEqual([]);
    expect(stderr()).toContain(
      "This deletes data and cannot be undone. Re-run with --yes to confirm.",
    );
    expect(process.exitCode).toBe(1);
  });

  it("asks at a terminal and deletes only after a yes", async () => {
    setTerminal(true);
    terminal.answer = "n";
    await host(["ext", "remove", "maps", "--remove-data"]);
    await host(["ext", "purge", "maps"]);
    expect(changeHostExtension).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    terminal.answer = "yes";
    process.exitCode = 0;
    await host(["ext", "remove", "maps", "--remove-data"]);
    await host(["ext", "purge", "maps"]);
    expect(changeHostExtension.mock.calls).toEqual([
      [{ action: "remove", target: { id: "maps", data: "remove" } }],
      [{ action: "purge", target: { id: "maps" } }],
    ]);
    expect(terminal.questions).toEqual([
      "Uninstall maps and delete its data? [y/N] ",
      "Delete the kept data of maps? [y/N] ",
      "Uninstall maps and delete its data? [y/N] ",
      "Delete the kept data of maps? [y/N] ",
    ]);
    expect(process.exitCode).toBe(0);
  });

  it.each(actions)(
    "%s prints exactly the transport's local refusal",
    async (_label, args, _request) => {
      changeHostExtension.mockRejectedValueOnce(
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

  it.each(actions)("%s keeps any other failure's text to itself", async (_label, args) => {
    changeHostExtension.mockRejectedValueOnce(
      Object.assign(new Error("SECRET_SENTINEL \u001b[31mdocker stderr"), {
        stderr: "SECRET_SENTINEL",
      }),
    );
    await host([...args]);
    expect(stderr()).toMatch(/without a confirmed result/);
    expect(stderr()).toMatch(/Admin → Activity/);
    expect(`${stdout()}${stderr()}`).not.toContain("SECRET_SENTINEL");
    expect(`${stdout()}${stderr()}`).not.toContain("\u001b");
    expect(stdout()).not.toMatch(/queued/);
    expect(process.exitCode).toBe(1);
  });

  it.each([
    [{}],
    [{ jobId: "" }],
    [{ jobId: JOB, secret: "SECRET_SENTINEL" }],
    [{ jobId: "SECRET_SENTINEL\u001b[31m" }],
    [{ jobId: 7 }],
    [undefined],
  ])("never reports a malformed acceptance %j as a queued job", async (accepted) => {
    for (const [, args] of actions) {
      changeHostExtension.mockResolvedValueOnce(accepted);
      vi.mocked(console.log).mockClear();
      vi.mocked(console.error).mockClear();
      process.exitCode = 0;
      await host([...args]);
      expect(process.exitCode).toBe(1);
      expect(stdout()).not.toMatch(/queued|undefined/);
      expect(stderr()).toMatch(/without a confirmed result/);
      expect(`${stdout()}${stderr()}`).not.toContain("SECRET_SENTINEL");
      expect(`${stdout()}${stderr()}`).not.toContain("\u001b");
    }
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
