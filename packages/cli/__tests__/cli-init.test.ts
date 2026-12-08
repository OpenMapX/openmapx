import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initInstance, registerInitCommand } from "../src/commands/init";
import { invocationPath, resolveInvocationPath } from "../src/lib/paths";

const EXAMPLE = readFileSync(
  resolve(import.meta.dirname, "../../../infra/docker/.env.example"),
  "utf8",
);
const LAYOUT = ["state", "data", "secrets", "backups", "overrides", "catalog-pins"];

let base: string;
let dir: string;
let stderr: string;

function touch(path: string) {
  mkdirSync(resolve(path, ".."), { recursive: true });
  writeFileSync(path, "DOMAIN=kept.example\n", { mode: 0o600 });
}

/** The configuration generations a render would have written. */
function generations(instance: string): string[] {
  const root = join(instance, "infra/docker/state/ops-agent/configuration");
  return existsSync(root) ? readdirSync(root) : [];
}

async function runCli(args: string[]): Promise<{ code: number; stderr: string }> {
  const program = new Command();
  program.exitOverride();
  registerInitCommand(program);
  await program.parseAsync(args, { from: "user" });
  return { code: Number(process.exitCode ?? 0), stderr };
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "openmapx-init-")));
  dir = join(base, "srv/openmapx");
  mkdirSync(dir, { recursive: true });
  stderr = "";
  vi.spyOn(console, "error").mockImplementation((line: unknown) => {
    stderr += `${String(line)}\n`;
  });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", undefined);
  vi.stubEnv("INIT_CWD", undefined);
  vi.stubEnv("OPENMAPX_ROOT_DIR", undefined);
  process.exitCode = undefined;
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

describe("openmapx init", () => {
  // Frozen once released: the layout below infra/docker is what every later release reads.
  it("creates the layout and .env from the embedded example with the instance directory", async () => {
    expect(await runCli(["init", dir])).toEqual({ code: 0, stderr: "" });
    for (const name of LAYOUT)
      expect(statSync(join(dir, "infra/docker", name)).isDirectory()).toBe(true);
    expect(statSync(join(dir, "infra/docker/state")).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "infra/docker/secrets")).mode & 0o777).toBe(0o700);
    const env = readFileSync(join(dir, "infra/docker/.env"), "utf8");
    expect(env).toMatch(new RegExp(`^OPENMAPX_HOST_DIR=${dir}$`, "m"));
    expect(statSync(join(dir, "infra/docker/.env")).mode & 0o777).toBe(0o600);
    const owner = statSync(dir);
    expect(env).toMatch(new RegExp(`^UID=${owner.uid}$`, "m"));
    expect(env).toMatch(new RegExp(`^GID=${owner.gid}$`, "m"));
    // Everything else is the example's text.
    expect(
      env
        .replace(`OPENMAPX_HOST_DIR=${dir}\n`, "OPENMAPX_HOST_DIR=\n")
        .replace(`\nUID=${owner.uid}\n`, "\n# UID=\n")
        .replace(`\nGID=${owner.gid}\n`, "\n# GID=\n"),
    ).toBe(EXAMPLE);
    expect(generations(dir)).toEqual([]);
  });

  it("creates the layout without .env with --no-env", async () => {
    expect((await runCli(["init", dir, "--no-env"])).code).toBe(0);
    for (const name of LAYOUT) expect(existsSync(join(dir, "infra/docker", name))).toBe(true);
    expect(existsSync(join(dir, "infra/docker/.env"))).toBe(false);
  });

  it("keeps an existing layout and the operator's .env with --no-env", async () => {
    touch(join(dir, "infra/docker/.env"));
    mkdirSync(join(dir, "infra/docker/data/osm"), { recursive: true });
    expect((await runCli(["init", dir, "--no-env"])).code).toBe(0);
    expect(readFileSync(join(dir, "infra/docker/.env"), "utf8")).toBe("DOMAIN=kept.example\n");
    expect(existsSync(join(dir, "infra/docker/data/osm"))).toBe(true);
  });

  it("refuses an existing .env and renders nothing", async () => {
    touch(join(dir, "infra/docker/.env"));
    const result = await runCli(["init", dir]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("already exists");
    expect(readFileSync(join(dir, "infra/docker/.env"), "utf8")).toBe("DOMAIN=kept.example\n");
    expect(existsSync(join(dir, "infra/docker/state"))).toBe(false);
    expect(generations(dir)).toEqual([]);
  });

  it("refuses a directory that does not exist", async () => {
    const result = await runCli(["init", join(base, "missing")]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("does not exist");
    expect(existsSync(join(base, "missing"))).toBe(false);
  });

  it("refuses a directory root owns, writing nothing", () => {
    expect(() => initInstance(dir, { env: true, owner: () => ({ uid: 0, gid: 0 }) })).toThrow(
      /owned by root/,
    );
    expect(() => initInstance(dir, { env: false, owner: () => ({ uid: 0, gid: 0 }) })).toThrow(
      /owned by root/,
    );
    expect(existsSync(join(dir, "infra"))).toBe(false);
  });

  it("refuses to run as another user than the directory's owner", () => {
    const uid = process.geteuid?.();
    if (uid === undefined || uid === 0) return;
    expect(() =>
      initInstance(dir, { env: true, owner: () => ({ uid: uid + 1, gid: uid + 1 }) }),
    ).toThrow(new RegExp(`Run openmapx init as uid ${uid + 1}`));
    expect(existsSync(join(dir, "infra"))).toBe(false);
  });

  describe("under the launcher", () => {
    beforeEach(() => {
      vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
      vi.stubEnv("OPENMAPX_ROOT_DIR", dir);
    });

    it("initializes the instance named relative to the working directory", async () => {
      vi.stubEnv("INIT_CWD", dir);
      expect((await runCli(["init", "."])).code).toBe(0);
      expect(readFileSync(join(dir, "infra/docker/.env"), "utf8")).toMatch(
        new RegExp(`^OPENMAPX_HOST_DIR=${dir}$`, "m"),
      );
    });

    it("refuses a path outside the mounted directories", async () => {
      vi.stubEnv("INIT_CWD", join(base, "home/op"));
      const result = await runCli(["init", join(base, "etc/openmapx")]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        `${join(base, "etc/openmapx")} is outside the instance directory and the current directory, which the launcher mounts.`,
      );
    });
  });
});

describe("resolveInvocationPath", () => {
  it("refuses a path outside the mounted directories under the launcher", () => {
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
    vi.stubEnv("INIT_CWD", "/home/op");
    vi.stubEnv("OPENMAPX_ROOT_DIR", "/srv/openmapx");
    expect(() => resolveInvocationPath("/etc/passwd")).toThrow(
      "/etc/passwd is outside the instance directory and the current directory, which the launcher mounts.",
    );
    expect(() => resolveInvocationPath("../other/x.tar.gz")).toThrow(
      "/home/other/x.tar.gz is outside the instance directory",
    );
    expect(() => resolveInvocationPath("/srv/openmapx-old/x")).toThrow(/outside/);
    expect(resolveInvocationPath("x.tar.gz")).toBe("/home/op/x.tar.gz");
    expect(resolveInvocationPath("/srv/openmapx/infra/docker/backups/a")).toBe(
      "/srv/openmapx/infra/docker/backups/a",
    );
    expect(resolveInvocationPath("/srv/openmapx")).toBe("/srv/openmapx");
    // Resolution alone keeps the working-directory rule and leaves the mount check to the caller.
    expect(invocationPath("/etc/passwd")).toBe("/etc/passwd");
  });

  it("accepts only paths in the instance when the working directory is not passed", () => {
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
    vi.stubEnv("INIT_CWD", undefined);
    vi.stubEnv("OPENMAPX_ROOT_DIR", "/srv/openmapx");
    expect(resolveInvocationPath("/srv/openmapx/a")).toBe("/srv/openmapx/a");
    expect(() => resolveInvocationPath("/home/op/a")).toThrow(/outside/);
    expect(() => resolveInvocationPath("a")).toThrow(
      /not reachable inside the launcher's container/,
    );
  });

  it("resolves any path outside the launcher", () => {
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", undefined);
    vi.stubEnv("INIT_CWD", "/home/op");
    expect(resolveInvocationPath("/etc/passwd")).toBe("/etc/passwd");
    expect(resolveInvocationPath("x")).toBe("/home/op/x");
  });
});
