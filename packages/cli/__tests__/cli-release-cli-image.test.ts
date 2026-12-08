import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { services } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerReleaseCommands } from "../src/commands/release";
import { pullReleaseImage, resolveConfiguredRelease } from "../src/lib/launcher-reexec";

vi.mock("../src/lib/launcher-reexec", async (original) => ({
  ...(await original<typeof import("../src/lib/launcher-reexec")>()),
  resolveConfiguredRelease: vi.fn(),
  pullReleaseImage: vi.fn(async () => undefined),
}));

const OPS_AGENT = `ghcr.io/openmapx/ops-agent@sha256:${"b".repeat(64)}`;
const CANONICAL = `sha256:${"c".repeat(64)}`;

function resolvesTo(opsAgent: string) {
  vi.mocked(resolveConfiguredRelease).mockResolvedValue({
    manifest: { images: { "ops-agent": opsAgent } },
    manifestDigest: CANONICAL,
    ociDigest: `sha256:${"a".repeat(64)}`,
  } as unknown as services.ResolvedReleaseManifest);
}

let stdout: string;
let stderr: string;
beforeEach(() => {
  stdout = "";
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });
  vi.spyOn(console, "error").mockImplementation((line: unknown) => {
    stderr += `${String(line)}\n`;
  });
  process.exitCode = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

async function output(args: string[]): Promise<string> {
  const program = new Command();
  program.exitOverride();
  registerReleaseCommands(program);
  await program.parseAsync(args, { from: "user" });
  return stdout;
}

describe("release cli-image", () => {
  // Frozen once released: a change here is a launcher interface change.
  it("prints the verified ops-agent image and the canonical manifest digest", async () => {
    resolvesTo(OPS_AGENT);
    expect(await output(["release", "cli-image", "v1.0.0"])).toBe(`${OPS_AGENT} ${CANONICAL}\n`);
    expect(resolveConfiguredRelease).toHaveBeenCalledWith("v1.0.0");
    expect(pullReleaseImage).toHaveBeenCalledWith(OPS_AGENT);
    expect(process.exitCode).toBeUndefined();
  });

  it("writes its progress to stderr only", async () => {
    resolvesTo(OPS_AGENT);
    await output(["release", "cli-image", "v1.0.0"]);
    expect(stdout.split("\n").filter(Boolean)).toHaveLength(1);
    expect(stderr).toContain("v1.0.0");
  });

  it("refuses a release whose ops-agent image is not named by its digest, pulling nothing", async () => {
    resolvesTo("ghcr.io/openmapx/ops-agent:v1.0.0");
    expect(await output(["release", "cli-image", "v1.0.0"])).toBe("");
    expect(pullReleaseImage).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("prints nothing on stdout when the pull fails", async () => {
    resolvesTo(OPS_AGENT);
    vi.mocked(pullReleaseImage).mockRejectedValueOnce(new Error("docker pull failed"));
    expect(await output(["release", "cli-image", "v1.0.0"])).toBe("");
    expect(stderr).toContain("docker pull failed");
    expect(process.exitCode).toBe(1);
  });
});

describe("the CLI entry under a launcher", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "openmapx-launcher-version-"));
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
    mkdirSync(join(root, "infra/docker"), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const runCli = async (args: string[], env: Record<string, string>) => {
    const exec = promisify(execFile);
    try {
      const result = await exec(
        resolve("packages/cli/node_modules/.bin/tsx"),
        [
          "--tsconfig",
          resolve("packages/cli/tsconfig.json"),
          resolve("packages/cli/src/index.ts"),
          ...args,
        ],
        { env: { ...process.env, OPENMAPX_ROOT_DIR: root, ...env }, timeout: 30_000 },
      );
      return { code: 0, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
    }
  };

  it("refuses an unsupported launcher version with the install command", async () => {
    const result = await runCli(["check"], { OPENMAPX_LAUNCHER_VERSION: "2" });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(
      "This launcher speaks interface 2, which this release does not support. Run: openmapx launcher install <path of your launcher>",
    );
    // The launcher's container can write only the instance and the working directory; a launcher
    // in /usr/local/bin is replaced from the host.
    expect(result.stderr).toContain(
      "openmapx launcher print > openmapx.new && sudo install -m 0755 openmapx.new /usr/local/bin/openmapx",
    );
  });

  it("still installs its own launcher under an unsupported launcher version", async () => {
    const result = await runCli(["launcher", "print", "--image", OPS_AGENT], {
      OPENMAPX_LAUNCHER_VERSION: "2",
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`BOOTSTRAP_IMAGE='${OPS_AGENT}'`);
  });
});
