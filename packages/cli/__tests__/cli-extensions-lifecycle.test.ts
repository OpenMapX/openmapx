import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiClientError } from "@openmapx/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  enableAdminExtension: vi.fn(),
  disableAdminExtension: vi.fn(),
  removeAdminExtension: vi.fn(),
  purgeAdminExtension: vi.fn(),
  setAdminExtensionPrereleases: vi.fn(),
  listAdminInstalledExtensions: vi.fn(),
  listAdminExtensionCatalog: vi.fn(),
  listAdminRetainedExtensions: vi.fn(),
}));
vi.mock("@openmapx/core/api-admin-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core/api-admin-sdk")>()),
  ...sdk,
}));
const offlineDisable = vi.hoisted(() => vi.fn(async () => 0));
vi.mock("../src/commands/extensions-offline", () => ({ disableExtensionOffline: offlineDisable }));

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

const {
  enableAdminExtension,
  disableAdminExtension,
  removeAdminExtension,
  purgeAdminExtension,
  setAdminExtensionPrereleases,
  listAdminInstalledExtensions,
  listAdminExtensionCatalog,
  listAdminRetainedExtensions,
} = sdk;

let sessionDir: string;
let sessionFile: string;
let savedExitCode: typeof process.exitCode;
let savedIsTTY: boolean | undefined;

function makeProgram(): Command {
  const program = new Command()
    .exitOverride()
    .configureOutput({ writeErr: (message) => console.error(message) });
  registerExtCommands(program);
  return program;
}
/** Runs a command line as an operator types it, with the administrator session file. */
async function run(args: string[]): Promise<void> {
  await makeProgram().parseAsync([...args, "--session-file", sessionFile], { from: "user" });
}
const stdout = () => vi.mocked(console.log).mock.calls.flat().join("\n");
const stderr = () => vi.mocked(console.error).mock.calls.flat().join("\n");
const accepted = (jobId = "job-1") => ({
  status: 202,
  data: { jobId },
  headers: new Headers({ "content-type": "application/json" }),
});
const conflict = (payload: unknown, status = 409) => new ApiClientError(status, payload, null);
function setTerminal(isTTY: boolean): void {
  Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
}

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
  for (const fn of Object.values(sdk)) fn.mockReset();
  for (const fn of [
    enableAdminExtension,
    disableAdminExtension,
    removeAdminExtension,
    purgeAdminExtension,
  ])
    fn.mockResolvedValue(accepted());
  setAdminExtensionPrereleases.mockResolvedValue({
    status: 200,
    data: { ok: true },
    headers: new Headers(),
  });
  offlineDisable.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  rmSync(sessionDir, { recursive: true, force: true });
  process.exitCode = savedExitCode;
  setTerminal(savedIsTTY ?? false);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("extension lifecycle commands", () => {
  it.each([
    ["disable", []],
    ["enable", []],
    ["remove", ["--keep-data"]],
    ["purge", ["--yes"]],
  ])("says that %s acceptance still needs a finished job", async (command, flags) => {
    await run(["extensions", command as string, "maps", ...(flags as string[])]);
    expect(stdout()).toContain("The job still has to finish. Follow it under Admin → Activity.");
    expect(process.exitCode).toBe(0);
  });
  it("queues the disable through the API by default and leaves --offline to the host path", async () => {
    await run(["extensions", "disable", "maps"]);
    expect(disableAdminExtension).toHaveBeenCalledWith("maps", undefined, expect.anything());
    expect(stdout()).toContain("Disable queued (job job-1).");
    expect(process.exitCode).toBe(0);
    disableAdminExtension.mockClear();
    await run(["ext", "disable", "maps", "--offline"]);
    expect(disableAdminExtension).not.toHaveBeenCalled();
    expect(offlineDisable).toHaveBeenCalledWith("maps");
  });

  it("disables offline without an administrator session", async () => {
    await makeProgram().parseAsync(["ext", "disable", "maps", "--offline"], { from: "user" });
    expect(offlineDisable).toHaveBeenCalledWith("maps");
    expect(disableAdminExtension).not.toHaveBeenCalled();
  });

  it("asks for the session file when disabling online without one", async () => {
    await makeProgram().parseAsync(["ext", "disable", "maps"], { from: "user" });
    expect(disableAdminExtension).not.toHaveBeenCalled();
    expect(stderr()).toContain("--session-file");
    expect(process.exitCode).toBe(1);
  });

  it("refuses to remove without a data choice and sends nothing", async () => {
    await run(["extensions", "remove", "maps"]);
    expect(removeAdminExtension).not.toHaveBeenCalled();
    expect(stderr()).toContain("Choose --keep-data or --remove-data.");
    expect(process.exitCode).toBe(1);
  });

  it("refuses both data choices at once and sends nothing", async () => {
    await run(["extensions", "remove", "maps", "--keep-data", "--remove-data", "--yes"]);
    expect(removeAdminExtension).not.toHaveBeenCalled();
    expect(stderr()).toContain("Choose --keep-data or --remove-data.");
    expect(process.exitCode).toBe(1);
  });

  it("sends the chosen data option", async () => {
    await run(["extensions", "remove", "maps", "--remove-data", "--yes"]);
    expect(removeAdminExtension).toHaveBeenCalledWith(
      "maps",
      { data: "remove" },
      expect.anything(),
    );
    expect(stdout()).toContain("Remove queued (job job-1).");
    removeAdminExtension.mockClear();
    await run(["extensions", "remove", "maps", "--keep-data"]);
    expect(removeAdminExtension).toHaveBeenCalledWith("maps", { data: "keep" }, expect.anything());
  });

  it("never prompts for a data deletion without a terminal and says how to confirm it", async () => {
    await run(["extensions", "remove", "maps", "--remove-data"]);
    await run(["extensions", "purge", "maps"]);
    expect(removeAdminExtension).not.toHaveBeenCalled();
    expect(purgeAdminExtension).not.toHaveBeenCalled();
    expect(stderr()).toContain("--yes");
    expect(process.exitCode).toBe(1);
  });

  it("asks at a terminal and deletes only after a yes", async () => {
    setTerminal(true);
    terminal.questions = [];
    terminal.answer = "n";
    await run(["extensions", "remove", "maps", "--remove-data"]);
    expect(removeAdminExtension).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    terminal.answer = "yes";
    process.exitCode = 0;
    await run(["extensions", "purge", "maps"]);
    expect(purgeAdminExtension).toHaveBeenCalledTimes(1);
    expect(terminal.questions).toEqual([
      "Uninstall maps and delete its data? [y/N] ",
      "Delete the kept data of maps? [y/N] ",
    ]);
  });

  it("says erasures are pending when keeping the data is refused", async () => {
    removeAdminExtension.mockRejectedValue(
      conflict({ error: "Erasures are pending", pendingErasures: 2 }),
    );
    await run(["extensions", "remove", "maps", "--keep-data"]);
    expect(stderr()).toContain(
      "2 erasure request(s) are pending; enable the extension so they can run, or use --remove-data.",
    );
    expect(process.exitCode).toBe(1);
  });

  it("prints the advisory and the key to acknowledge", async () => {
    enableAdminExtension.mockRejectedValue(
      conflict({
        error: "Extension is under a security advisory",
        advisory: { key: "a".repeat(64), reason: "credential theft", maxVersion: "1.2.0" },
      }),
    );
    await run(["extensions", "enable", "maps"]);
    expect(stderr()).toContain(
      "Security advisory: credential theft Affects version 1.2.0 and earlier; update to a later version.",
    );
    expect(stderr()).toContain(`--acknowledge-advisory ${"a".repeat(64)}`);
    expect(process.exitCode).toBe(1);
  });

  it("words an advisory that covers every version", async () => {
    enableAdminExtension.mockRejectedValue(
      conflict({
        error: "advisory",
        advisory: { key: "b".repeat(64), reason: "backdoor", maxVersion: null },
      }),
    );
    await run(["extensions", "enable", "maps"]);
    expect(stderr()).toContain("Security advisory: backdoor Affects every version.");
  });

  it("enables with the acknowledged advisory key", async () => {
    await run(["extensions", "enable", "maps", "--acknowledge-advisory", "a".repeat(64)]);
    expect(enableAdminExtension).toHaveBeenCalledWith(
      "maps",
      { acknowledgeAdvisory: "a".repeat(64) },
      expect.anything(),
    );
    expect(stdout()).toContain("Enable queued (job job-1).");
    enableAdminExtension.mockClear();
    await run(["extensions", "enable", "maps"]);
    expect(enableAdminExtension).toHaveBeenCalledWith("maps", undefined, expect.anything());
  });

  it("refuses a malformed advisory key and sends nothing", async () => {
    await run(["extensions", "enable", "maps", "--acknowledge-advisory", "not-a-key"]);
    expect(enableAdminExtension).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("prints a refusal by its code and exits non-zero", async () => {
    enableAdminExtension.mockRejectedValue(
      conflict({ code: "EXTENSION_ALREADY_ENABLED", error: "Extension is already enabled" }),
    );
    await run(["extensions", "enable", "maps"]);
    expect(stderr()).toContain(
      'HTTP 409 EXTENSION_ALREADY_ENABLED: "Extension is already enabled"',
    );
    expect(process.exitCode).toBe(1);
  });

  it("says that another change of the extension is still running", async () => {
    const error =
      'Another change of extension "maps" is queued or running; wait for it to finish (see Activity), then try again';
    enableAdminExtension.mockRejectedValue(conflict({ code: "EXTENSION_JOB_ACTIVE", error }));
    await run(["extensions", "enable", "maps"]);
    expect(stderr()).toContain(`HTTP 409 EXTENSION_JOB_ACTIVE: ${JSON.stringify(error)}`);
    expect(process.exitCode).toBe(1);
  });

  it("says that no data of the extension is kept", async () => {
    purgeAdminExtension.mockRejectedValue(
      conflict({ code: "EXTENSION_NOT_RETAINED", error: 'No data of extension "maps" is kept' }),
    );
    await run(["extensions", "purge", "maps", "--yes"]);
    expect(stderr()).toContain('EXTENSION_NOT_RETAINED: "No data of extension \\"maps\\" is kept"');
    expect(process.exitCode).toBe(1);
  });

  it("queues the removal of kept data", async () => {
    await run(["extensions", "purge", "maps", "--yes"]);
    expect(purgeAdminExtension).toHaveBeenCalledWith("maps", undefined, expect.anything());
    expect(stdout()).toContain("Data removal queued (job job-1).");
  });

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
          {
            ...row,
            id: "on",
            enabled: true,
            disabledReason: null,
            advisoryKey: null,
            advisoryAcknowledged: false,
          },
          {
            ...row,
            id: "on-adv",
            enabled: true,
            disabledReason: null,
            advisoryKey: "a".repeat(64),
            advisoryAcknowledged: false,
          },
          {
            ...row,
            id: "on-ack",
            enabled: true,
            disabledReason: null,
            advisoryKey: "b".repeat(64),
            advisoryAcknowledged: true,
          },
          {
            ...row,
            id: "off",
            enabled: false,
            disabledReason: "admin",
            advisoryKey: null,
            advisoryAcknowledged: false,
          },
          {
            ...row,
            id: "adv",
            enabled: false,
            disabledReason: "advisory",
            advisoryKey: "c".repeat(64),
            advisoryAcknowledged: false,
          },
          {
            ...row,
            id: "old",
            enabled: false,
            disabledReason: "incompatible",
            advisoryKey: null,
            advisoryAcknowledged: false,
          },
        ],
      },
    });
    await run(["extensions", "list"]);
    for (const state of [
      "State",
      "enabled",
      "enabled (advisory)",
      "enabled (advisory acknowledged)",
      "disabled",
      "disabled (advisory)",
      "disabled (incompatible)",
    ])
      expect(stdout()).toContain(state);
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

  it.each([
    ["disable", [], disableAdminExtension],
    ["enable", [], enableAdminExtension],
    ["remove", ["--keep-data"], removeAdminExtension],
    ["purge", ["--yes"], purgeAdminExtension],
  ])("honours 429 Retry-After once for %s using fake timers", async (command, flags, fn) => {
    vi.useFakeTimers();
    try {
      fn.mockRejectedValueOnce(
        new ApiClientError(429, { error: "limit" }, 15),
      ).mockResolvedValueOnce(accepted("job-after-wait"));
      const pending = run(["extensions", command as string, "maps", ...(flags as string[])]);
      await vi.advanceTimersByTimeAsync(15_000);
      await pending;
      expect(fn).toHaveBeenCalledTimes(2);
      expect(stdout()).toContain("job-after-wait");
      expect(process.exitCode).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
