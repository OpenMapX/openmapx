import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerSystemCommands } from "../src/commands/system";
import { runHostConverge } from "../src/lib/host-converge";

vi.mock("../src/lib/host-converge", async (original) => ({
  ...(await original<typeof import("../src/lib/host-converge")>()),
  runHostConverge: vi.fn(async () => 0),
}));

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-system-converge-"));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(root, "infra", "docker"), { recursive: true });
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  vi.mocked(runHostConverge).mockClear();
});
afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

function program() {
  const errors: string[] = [];
  const value = new Command()
    .exitOverride()
    .configureOutput({ writeErr: (text) => errors.push(text), writeOut: () => undefined });
  registerSystemCommands(value);
  return { value, errors };
}
const commandOf = (value: Command, name: string) =>
  value.commands
    .find((command) => command.name() === "system")
    ?.commands.find((c) => c.name() === name);

describe("openmapx system converge", () => {
  it("is an operator command on the host: it takes no administrator session, origin or loopback option", () => {
    const { value } = program();
    const converge = commandOf(value, "converge");
    expect(converge?.options.map((option) => option.long)).toEqual([]);
    // Diagnostics keeps its online and offline forms.
    expect(commandOf(value, "diagnostics")?.options.map((option) => option.long)).toEqual(
      expect.arrayContaining(["--out", "--offline", "--session-file", "--api-origin"]),
    );
  });

  it("refuses a session file instead of sending it anywhere", async () => {
    const { value, errors } = program();
    await expect(
      value.parseAsync(["system", "converge", "--session-file", join(root, "session")], {
        from: "user",
      }),
    ).rejects.toThrow(/unknown option '--session-file'/);
    expect(errors.join("")).toContain("unknown option '--session-file'");
    expect(runHostConverge).not.toHaveBeenCalled();
  });

  it("runs the host converge of this instance with a stop signal, without the administrative API", async () => {
    const fetch = vi.fn(async () => {
      throw Error("The administrative API was called");
    });
    vi.stubGlobal("fetch", fetch);
    vi.mocked(runHostConverge).mockResolvedValueOnce(0);
    const { value } = program();
    await value.parseAsync(["system", "converge"], { from: "user" });
    expect(runHostConverge).toHaveBeenCalledTimes(1);
    const [input] = vi.mocked(runHostConverge).mock.calls[0] ?? [];
    expect(input?.infraDir).toBe(join(root, "infra", "docker"));
    expect(input?.signal).toBeInstanceOf(AbortSignal);
    expect(input?.signal.aborted).toBe(false);
    expect(process.exitCode ?? 0).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("exits 1 when the converge did not complete", async () => {
    vi.mocked(runHostConverge).mockResolvedValueOnce(1);
    const { value } = program();
    await value.parseAsync(["system", "converge"], { from: "user" });
    expect(process.exitCode).toBe(1);
  });

  it("no longer drives the administrator's converge job through the API", async () => {
    const module = await import("../src/lib/system-update");
    expect(module).not.toHaveProperty("runSystemConverge");
    expect(module).toHaveProperty("runUpdateCheck");
  });

  it("is the command the owed-links notice names", () => {
    const { value } = program();
    const system = value.commands.find((command) => command.name() === "system");
    expect(system?.commands.map((command) => command.name())).toEqual(["converge", "diagnostics"]);
    const notice = readFileSync(
      join(import.meta.dirname, "../src/lib/host-release-attempt.ts"),
      "utf8",
    );
    expect(notice).toContain("openmapx system converge");
  });
});
