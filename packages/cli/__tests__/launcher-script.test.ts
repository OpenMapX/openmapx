import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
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
import { launcherScriptFor, registerLauncherCommands } from "../src/commands/launcher";
import { type LauncherContext, launcherRunArgs } from "../src/lib/launcher-reexec";
import { LAUNCHER_SCRIPT } from "../src/lib/launcher-script";

const SCRIPT = resolve(import.meta.dirname, "../launcher/openmapx");
const IMG = `ghcr.io/openmapx/ops-agent@sha256:${"a".repeat(64)}`;
const BOOTSTRAP_IMG = `ghcr.io/openmapx/ops-agent@sha256:${"9".repeat(64)}`;
const BOOTSTRAP = `OPENMAPX_LAUNCHER_IMAGE=${BOOTSTRAP_IMG}`;
const SOCKET = "/var/run/docker.sock";

let base: string;
let fake: string;
let bin: string;
let launcher: string;
let instance: string;
let home: string;
let emptyDir: string;

const hex = (value: string) => Buffer.from(value).toString("hex");

/** The test's own `docker`, `ls` and `id` shims, first on PATH; the script itself has no test hook. */
function writeShims() {
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
n=$(cat "$FAKE/count" 2>/dev/null || echo 0)
: > "$FAKE/call-$n"
for arg in "$@"; do printf '%s\\n' "$arg" >> "$FAKE/call-$n"; done
echo $((n + 1)) > "$FAKE/count"
key=
seen=
for arg in "$@"; do
  if [ -n "$seen" ]; then key="\${key:+$key }$arg"; fi
  if [ "$arg" = dist/cli.mjs ]; then seen=1; fi
done
if [ -n "$key" ]; then
  name=$(printf '%s' "$key" | od -An -tx1 | tr -d ' \\n')
  if [ -f "$FAKE/answers/$name" ]; then cat "$FAKE/answers/$name"; fi
fi
exit 0
`,
  );
  writeFileSync(
    join(bin, "ls"),
    `#!/bin/sh
for last in "$@"; do :; done
name=$(printf '%s' "$last" | od -An -tx1 | tr -d ' \\n')
if [ -f "$FAKE/owners/$name" ]; then
  read -r uid gid < "$FAKE/owners/$name"
  printf 'drwxr-xr-x  2 %s  %s  64 Jan  1 00:00 %s\\n' "$uid" "$gid" "$last"
  exit 0
fi
exec /bin/ls "$@"
`,
  );
  writeFileSync(
    join(bin, "id"),
    `#!/bin/sh
if [ "$1" = -u ] && [ -n "\${FAKE_UID:-}" ]; then echo "$FAKE_UID"; exit 0; fi
exec /usr/bin/id "$@"
`,
  );
  for (const name of ["docker", "ls", "id"]) chmodSync(join(bin, name), 0o755);
}

function ownedBy(path: string, uid: number, gid: number) {
  writeFileSync(join(fake, "owners", hex(path)), `${uid} ${gid}\n`);
}

function stateOwnedBy(dir: string, uid: number, gid: number) {
  const state = join(dir, "infra/docker/state");
  mkdirSync(state, { recursive: true });
  ownedBy(state, uid, gid);
}

function writeCliImage(dir: string, image: string) {
  const current = join(dir, "infra/docker/state/ops-agent/configuration/current");
  mkdirSync(current, { recursive: true });
  writeFileSync(join(current, "cli-image"), `${image}\n`);
}

function ownerOf(dir: string): number {
  return statSync(dir).uid;
}

function fakeDockerAnswers(answers: Record<string, string>) {
  for (const [key, stdout] of Object.entries(answers))
    writeFileSync(join(fake, "answers", hex(key)), `${stdout}\n`);
}

function dockerCalls(): string[][] {
  return readdirSync(fake)
    .filter((name) => name.startsWith("call-"))
    .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
    .map((name) => readFileSync(join(fake, name), "utf8").split("\n").slice(0, -1));
}

function dockerArgvOfCall(index: number): string[] {
  const call = dockerCalls()[index];
  if (!call) throw new Error(`docker was not called ${index + 1} times`);
  return call;
}

function dockerArgv(): string[] {
  const calls = dockerCalls();
  return dockerArgvOfCall(calls.length - 1);
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Runs `argv` with a terminal on stdin and stdout, through script(1). */
function withTerminal(argv: string[]): [string, string[]] {
  if (process.platform === "darwin") return ["script", ["-q", "/dev/null", ...argv]];
  return ["script", ["-q", "-e", "-c", argv.map(shellQuote).join(" "), "/dev/null"]];
}

function runLauncher(
  args: string[],
  options: {
    cwd: string;
    env?: Record<string, string>;
    callerUid?: number;
    socketGid?: number;
    tty?: boolean;
  },
) {
  ownedBy(SOCKET, 0, options.socketGid ?? 999);
  rmSync(join(fake, "count"), { force: true });
  for (const name of readdirSync(fake))
    if (name.startsWith("call-")) rmSync(join(fake, name), { force: true });
  const argv = ["sh", launcher, ...args];
  const [command, commandArgs] = options.tty
    ? withTerminal(argv)
    : [argv[0] ?? "sh", argv.slice(1)];
  return spawnSync(command, commandArgs, {
    cwd: options.cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: base,
      FAKE: fake,
      FAKE_UID: String(options.callerUid ?? 1000),
      ...options.env,
    },
  });
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "openmapx-launcher-")));
  fake = join(base, "fake");
  bin = join(base, "bin");
  for (const dir of [join(fake, "owners"), join(fake, "answers"), bin])
    mkdirSync(dir, { recursive: true });
  writeShims();
  launcher = join(base, "openmapx");
  copyFileSync(SCRIPT, launcher);
  instance = join(base, "srv/openmapx");
  home = join(base, "home/op");
  emptyDir = join(base, "empty");
  for (const dir of [join(instance, "infra/docker"), home, emptyDir])
    mkdirSync(dir, { recursive: true });
  stateOwnedBy(instance, 1000, 1000);
  writeCliImage(instance, IMG);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("launcher interface version 1", () => {
  // Frozen once released: a change here is a launcher interface change.
  it("runs the image named by the current generation's cli-image with exactly the version-1 arguments", () => {
    writeCliImage(instance, IMG);
    stateOwnedBy(instance, 1000, 1000);
    const result = runLauncher(["control", "status"], {
      cwd: instance,
      callerUid: 1000,
      socketGid: 999,
      tty: false,
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(dockerCalls()).toHaveLength(1);
    expect(dockerArgv()).toEqual([
      "run",
      "--rm",
      "-i",
      "--network",
      "host",
      "--user",
      "1000:1000",
      "--group-add",
      "999",
      "-v",
      "/var/run/docker.sock:/var/run/docker.sock",
      "-v",
      `${instance}:${instance}`,
      "-w",
      instance,
      "-e",
      `OPENMAPX_ROOT_DIR=${instance}`,
      "-e",
      "OPENMAPX_LAUNCHER_VERSION=1",
      "-e",
      `OPENMAPX_LAUNCHER_IMAGE=${IMG}`,
      "-e",
      `INIT_CWD=${instance}`,
      "--entrypoint",
      "/sbin/tini",
      IMG,
      "--",
      "node",
      "dist/cli.mjs",
      "control",
      "status",
    ]);
  });

  // Frozen once released: a change here is a launcher interface change.
  it("mounts the working directory as well when it lies outside the instance", () => {
    runLauncher(["backup", "import", "x.omxbackup"], {
      cwd: home,
      env: { OPENMAPX_ROOT_DIR: instance },
      callerUid: 1000,
    });
    expect(dockerArgv()).toEqual(
      expect.arrayContaining([
        "-v",
        `${instance}:${instance}`,
        "-v",
        `${home}:${home}`,
        "-w",
        home,
        "-e",
        `INIT_CWD=${home}`,
      ]),
    );
    const argv = dockerArgv();
    expect(argv.indexOf(`${home}:${home}`)).toBe(argv.indexOf(`${instance}:${instance}`) + 2);
  });

  // Frozen once released: a change here is a launcher interface change.
  it("runs as the owner of infra/docker/state when called as root, and refuses another user", () => {
    stateOwnedBy(instance, 1000, 1000);
    runLauncher(["check"], { cwd: instance, callerUid: 0 });
    expect(dockerArgv()).toEqual(expect.arrayContaining(["--user", "1000:1000"]));
    const refused = runLauncher(["check"], { cwd: instance, callerUid: 1001 });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("Run openmapx as 1000 or root");
    expect(dockerCalls()).toEqual([]);
  });

  // Frozen once released: a change here is a launcher interface change.
  it("falls back to the working directory as instance and uses BOOTSTRAP_IMAGE before any generation exists", () => {
    writeFileSync(launcher, launcherScriptFor(BOOTSTRAP_IMG));
    const uid = ownerOf(emptyDir);
    const gid = statSync(emptyDir).gid;
    const result = runLauncher(["init", "."], { cwd: emptyDir, callerUid: uid });
    expect(result.stderr).toBe("");
    expect(dockerArgv()).toEqual(
      expect.arrayContaining([
        "--user",
        `${uid}:${gid}`,
        "-e",
        `OPENMAPX_ROOT_DIR=${emptyDir}`,
        BOOTSTRAP,
        BOOTSTRAP_IMG,
      ]),
    );
    expect(dockerArgv().filter((arg) => arg === `${emptyDir}:${emptyDir}`)).toHaveLength(1);
  });

  // Frozen once released: a change here is a launcher interface change.
  it("finds the instance upward from the working directory", () => {
    const nested = join(instance, "infra/docker");
    runLauncher(["check"], { cwd: nested });
    const argv = dockerArgv();
    expect(argv).toEqual(
      expect.arrayContaining(["-e", `OPENMAPX_ROOT_DIR=${instance}`, "-w", nested]),
    );
    expect(argv).not.toContain(`${nested}:${nested}`);
  });

  it("refuses an instance directory that does not exist", () => {
    const result = runLauncher(["check"], {
      cwd: home,
      env: { OPENMAPX_ROOT_DIR: join(base, "srv/missing") },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("does not exist");
    expect(dockerCalls()).toEqual([]);
  });

  it("refuses a launcher without a bootstrap image before any generation exists", () => {
    const result = runLauncher(["init", "."], { cwd: emptyDir, callerUid: ownerOf(emptyDir) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("names no bootstrap image");
    expect(dockerCalls()).toEqual([]);
  });

  it("refuses a cli-image that is not named by its digest", () => {
    writeCliImage(instance, "ghcr.io/openmapx/ops-agent:main");
    const result = runLauncher(["check"], { cwd: instance });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("does not name an image by its digest");
    expect(dockerCalls()).toEqual([]);
  });

  // Frozen once released: a change here is a launcher interface change.
  it("runs an exact release through release cli-image without -t and passes OPENMAPX_LAUNCHER_RELEASE", () => {
    const releaseImage = `ghcr.io/openmapx/ops-agent@sha256:${"b".repeat(64)}`;
    const releaseDigest = `sha256:${"c".repeat(64)}`;
    fakeDockerAnswers({
      "release cli-image v1.0.0": `progress\n${releaseImage} ${releaseDigest}`,
    });
    const result = runLauncher(["--release", "v1.0.0", "backup", "list"], {
      cwd: instance,
      tty: true,
    });
    expect(result.status).toBe(0);
    expect(dockerCalls()).toHaveLength(2);
    expect(dockerArgvOfCall(0)).not.toContain("-t");
    expect(dockerArgvOfCall(0)).toEqual(
      expect.arrayContaining([IMG, "--", "node", "dist/cli.mjs", "release", "cli-image", "v1.0.0"]),
    );
    expect(dockerArgvOfCall(0).some((arg) => arg.startsWith("OPENMAPX_LAUNCHER_RELEASE="))).toBe(
      false,
    );
    expect(dockerArgvOfCall(1)).toEqual(
      expect.arrayContaining([
        "-t",
        "-e",
        `OPENMAPX_LAUNCHER_IMAGE=${releaseImage}`,
        "-e",
        `OPENMAPX_LAUNCHER_RELEASE=${releaseDigest}`,
        releaseImage,
      ]),
    );
    expect(dockerArgvOfCall(1).slice(-6)).toEqual([
      releaseImage,
      "--",
      "node",
      "dist/cli.mjs",
      "backup",
      "list",
    ]);
  });

  it("allocates a terminal only when stdin and stdout are terminals", () => {
    runLauncher(["check"], { cwd: instance, tty: true });
    expect(dockerArgv().slice(0, 4)).toEqual(["run", "--rm", "-i", "-t"]);
    runLauncher(["check"], { cwd: instance, tty: false });
    expect(dockerArgv()).not.toContain("-t");
  });

  it("runs nothing more when release cli-image prints no release image", () => {
    fakeDockerAnswers({ "release cli-image v1.0.0": "ghcr.io/openmapx/ops-agent:v1.0.0" });
    const result = runLauncher(["--release", "v1.0.0", "check"], { cwd: instance });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("printed no release image");
    expect(dockerCalls()).toHaveLength(1);
  });

  it("mounts no Docker configuration and passes none of the caller's environment", () => {
    runLauncher(["check"], {
      cwd: instance,
      env: { DOCKER_CONFIG: join(base, ".docker"), DATABASE_URL: "postgres://secret" },
    });
    const argv = dockerArgv().join(" ");
    expect(argv).not.toMatch(/\.docker|DOCKER_CONFIG/);
    expect(argv).not.toContain("secret");
    expect(dockerArgv().filter((_arg, index, all) => all[index - 1] === "-e")).toEqual([
      `OPENMAPX_ROOT_DIR=${instance}`,
      "OPENMAPX_LAUNCHER_VERSION=1",
      `OPENMAPX_LAUNCHER_IMAGE=${IMG}`,
      `INIT_CWD=${instance}`,
    ]);
  });

  it("keeps launcher-script.ts equal to the script file", () => {
    expect(LAUNCHER_SCRIPT).toBe(readFileSync(SCRIPT, "utf8"));
  });

  it("is executable in the repository", () => {
    const listed = spawnSync("git", ["ls-files", "--stage", SCRIPT], {
      cwd: resolve(import.meta.dirname, ".."),
      encoding: "utf8",
    });
    expect(listed.stdout).toMatch(/^100755 /);
  });

  // Frozen once released: a change here is a launcher interface change.
  it.each([["srv/openmapx"], ["srv/openmapx/infra"], ["home/op"]])(
    "agrees with launcherRunArgs for cwd /%s",
    (relative) => {
      const cwd = join(base, relative);
      const contextFor = (dir: string): LauncherContext => ({
        version: 1,
        image: IMG,
        release: null,
        rootDir: instance,
        cwd: dir,
        user: "1000:1000",
        dockerGid: 999,
        tty: false,
      });
      runLauncher(["check"], { cwd, env: { OPENMAPX_ROOT_DIR: instance } });
      // launcherRunArgs adds only "--pull=never" after "run"; the script's own run keeps Docker's default pull.
      expect(dockerArgv()).toEqual(
        launcherRunArgs(contextFor(cwd), { image: IMG, release: null, argv: ["check"] }).filter(
          (arg) => arg !== "--pull=never",
        ),
      );
    },
  );
});

describe("launcher print and install", () => {
  let printed: string;
  beforeEach(() => {
    printed = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      printed += String(chunk);
      return true;
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", "");
    process.exitCode = undefined;
  });
  afterEach(() => {
    process.exitCode = undefined;
  });

  const run = async (args: string[]) => {
    const program = new Command();
    program.exitOverride();
    registerLauncherCommands(program);
    await program.parseAsync(["launcher", ...args], { from: "user" });
  };

  it("sets only the bootstrap image of the script", () => {
    const script = launcherScriptFor(BOOTSTRAP_IMG);
    expect(script).toBe(
      LAUNCHER_SCRIPT.replace("\nBOOTSTRAP_IMAGE=''\n", `\nBOOTSTRAP_IMAGE='${BOOTSTRAP_IMG}'\n`),
    );
    expect(script).not.toBe(LAUNCHER_SCRIPT);
    expect(() => launcherScriptFor("ghcr.io/openmapx/ops-agent:main")).toThrow(/digest/);
  });

  it("prints the launcher for --image, else for the launcher's own image", async () => {
    await run(["print", "--image", BOOTSTRAP_IMG]);
    expect(printed).toBe(launcherScriptFor(BOOTSTRAP_IMG));
    printed = "";
    vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", IMG);
    await run(["print"]);
    expect(printed).toBe(launcherScriptFor(IMG));
  });

  it("refuses to print without an image", async () => {
    await run(["print"]);
    expect(printed).toBe("");
    expect(process.exitCode).toBe(1);
  });

  it("replaces the installed launcher with an executable file", async () => {
    vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", IMG);
    const target = join(base, "installed/openmapx");
    mkdirSync(join(base, "installed"));
    writeFileSync(target, "old launcher\n");
    await run(["install", target]);
    expect(process.exitCode).toBeUndefined();
    expect(readFileSync(target, "utf8")).toBe(launcherScriptFor(IMG));
    expect(statSync(target).mode & 0o777).toBe(0o755);
    expect(readdirSync(join(base, "installed"))).toEqual(["openmapx"]);
  });

  it("refuses to install without an image and leaves the installed launcher", async () => {
    const target = join(base, "openmapx-installed");
    writeFileSync(target, "old launcher\n");
    await run(["install", target]);
    expect(process.exitCode).toBe(1);
    expect(readFileSync(target, "utf8")).toBe("old launcher\n");
    expect(existsSync(`${target}.tmp`)).toBe(false);
  });
});
