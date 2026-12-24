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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launcherScriptFor, registerLauncherCommands } from "../src/commands/launcher";
import { type LauncherContext, launcherContext, launcherRunArgs } from "../src/lib/launcher-reexec";
import { LAUNCHER_SCRIPT } from "../src/lib/launcher-script";
import { assertReleaseClearable } from "../src/lib/release";
import { commitGeneration, emptyInstance, releaseWith } from "./helpers/release-helper-instance";

const SCRIPT = resolve(import.meta.dirname, "../launcher/openmapx");
const IMG = `ghcr.io/openmapx/cli@sha256:${"a".repeat(64)}`;
const BOOTSTRAP_IMG = `ghcr.io/openmapx/cli@sha256:${"9".repeat(64)}`;
const BOOTSTRAP = `OPENMAPX_LAUNCHER_IMAGE=${BOOTSTRAP_IMG}`;
const SOCKET = "/var/run/docker.sock";
const ENTRY = "/app/packages/cli/dist/cli.mjs";
const REPLACE_COMMAND =
  "openmapx launcher print > openmapx.new && sudo install -m 0755 openmapx.new /usr/local/bin/openmapx";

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
  if [ "$arg" = ${ENTRY} ]; then seen=1; fi
done
if [ -n "$key" ]; then
  name=$(printf '%s' "$key" | od -An -tx1 | tr -d ' \\n')
  if [ -f "$FAKE/answers/$name" ]; then cat "$FAKE/answers/$name"; fi
  if [ -f "$FAKE/exits/$name" ]; then exit "$(cat "$FAKE/exits/$name")"; fi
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
  read -r uid gid mode < "$FAKE/owners/$name"
  printf '%s  2 %s  %s  64 Jan  1 00:00 %s\\n' "$mode" "$uid" "$gid" "$last"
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

function ownedBy(path: string, uid: number, gid: number, mode = "drwxr-xr-x") {
  writeFileSync(join(fake, "owners", hex(path)), `${uid} ${gid} ${mode}\n`);
}

function stateOwnedBy(dir: string, uid: number, gid: number) {
  const state = join(dir, "infra/docker/state");
  mkdirSync(state, { recursive: true });
  ownedBy(state, uid, gid);
}

/** Every directory that leads to the image an instance names. */
function instanceOwnedBy(dir: string, uid: number, gid: number) {
  for (const path of [dir, join(dir, "infra"), join(dir, "infra/docker")]) ownedBy(path, uid, gid);
  stateOwnedBy(dir, uid, gid);
}

function writeCliImage(dir: string, image: string) {
  const current = join(dir, "infra/docker/state/host/configuration/current");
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

function fakeDockerExits(exits: Record<string, number>) {
  for (const [key, status] of Object.entries(exits))
    writeFileSync(join(fake, "exits", hex(key)), `${status}\n`);
}

/** The `-e` values of a docker argv, as the container's environment. */
function environmentOf(argv: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  argv.forEach((arg, index) => {
    if (argv[index - 1] !== "-e") return;
    const at = arg.indexOf("=");
    env[arg.slice(0, at)] = arg.slice(at + 1);
  });
  return env;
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
    /** A working directory the test host may lack, as `pwd -P` reports it. */
    pwd?: string;
  },
) {
  ownedBy(SOCKET, 0, options.socketGid ?? 999);
  rmSync(join(fake, "count"), { force: true });
  for (const name of readdirSync(fake))
    if (name.startsWith("call-")) rmSync(join(fake, name), { force: true });
  // `pwd` is a shell builtin, so its shim is a function defined before the script is sourced. It
  // answers only in the directory the test starts in, so the script's own `cd … && pwd -P` stays real.
  const argv = options.pwd
    ? [
        "sh",
        "-c",
        'pwd() { if [ "$(command pwd -P)" = "$FAKE_FROM" ]; then printf "%s\\n" "$FAKE_PWD"; else command pwd "$@"; fi; }; . "$FAKE_LAUNCHER"',
        "openmapx",
        ...args,
      ]
    : ["sh", launcher, ...args];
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
      FAKE_LAUNCHER: launcher,
      FAKE_FROM: options.cwd,
      FAKE_PWD: options.pwd ?? "",
      ...options.env,
    },
  });
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "openmapx-launcher-")));
  fake = join(base, "fake");
  bin = join(base, "bin");
  for (const dir of [join(fake, "owners"), join(fake, "answers"), join(fake, "exits"), bin])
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
      "/app/packages/cli/dist/cli.mjs",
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
        instance,
        "-e",
        `INIT_CWD=${home}`,
      ]),
    );
    const argv = dockerArgv();
    expect(argv.indexOf(`${home}:${home}`)).toBe(argv.indexOf(`${instance}:${instance}`) + 2);
  });

  // Frozen once released: a change here is a launcher interface change.
  it.each([
    ["/", "/", null],
    ["/root", "/root", "pwd"],
    ["/usr/local/bin", "/usr/local/bin", "pwd"],
    ["/app/packages/cli", "/app/packages/cli", "pwd"],
    ["/etc", "/etc", "pwd"],
    ["/home/node", "/home/node", "pwd"],
    ["/home", "/home", "pwd"],
    ["/var", "/var", "pwd"],
  ])(
    "runs in the instance and neither mounts nor passes a working directory of %s",
    (_name, dir, shim) => {
      const result = runLauncher(
        ["check"],
        shim
          ? { cwd: home, pwd: dir, env: { OPENMAPX_ROOT_DIR: instance } }
          : { cwd: dir, env: { OPENMAPX_ROOT_DIR: instance } },
      );
      expect(result.stderr).toBe("");
      const argv = dockerArgv();
      expect(argv.filter((_arg, index) => argv[index - 1] === "-v")).toEqual([
        `${SOCKET}:${SOCKET}`,
        `${instance}:${instance}`,
      ]);
      expect(argv[argv.indexOf("-w") + 1]).toBe(instance);
      expect(environmentOf(argv)).toEqual({
        OPENMAPX_ROOT_DIR: instance,
        OPENMAPX_LAUNCHER_VERSION: "1",
        OPENMAPX_LAUNCHER_IMAGE: IMG,
      });
    },
  );

  // Frozen once released: a change here is a launcher interface change.
  it("runs in the instance and passes a working directory inside it without mounting it again", () => {
    const nested = join(instance, "infra");
    for (const cwd of [instance, nested]) {
      runLauncher(["check"], { cwd, env: { OPENMAPX_ROOT_DIR: instance } });
      const argv = dockerArgv();
      expect(argv.filter((_arg, index) => argv[index - 1] === "-v")).toEqual([
        `${SOCKET}:${SOCKET}`,
        `${instance}:${instance}`,
      ]);
      expect(argv[argv.indexOf("-w") + 1]).toBe(instance);
      expect(environmentOf(argv).INIT_CWD).toBe(cwd);
    }
  });

  it("mounts and passes a working directory under /usr only through the shim's answer", () => {
    // The shim's own directory is a normal one: without the shim the same run mounts it.
    runLauncher(["check"], { cwd: home, env: { OPENMAPX_ROOT_DIR: instance } });
    expect(environmentOf(dockerArgv()).INIT_CWD).toBe(home);
    runLauncher(["check"], {
      cwd: home,
      pwd: "/usr/local/bin",
      env: { OPENMAPX_ROOT_DIR: instance },
    });
    expect(environmentOf(dockerArgv()).INIT_CWD).toBeUndefined();
  });

  it("refuses / as the instance directory", () => {
    const runs: { cwd: string; env: Record<string, string> }[] = [
      { cwd: "/", env: {} },
      { cwd: home, env: { OPENMAPX_ROOT_DIR: "/" } },
    ];
    for (const options of runs) {
      const result = runLauncher(["check"], options);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("The instance directory cannot be /");
      expect(dockerCalls()).toEqual([]);
    }
  });

  it("refuses a DOCKER_HOST or DOCKER_CONTEXT naming another daemon than the mounted socket", () => {
    const refused: Record<string, string>[] = [
      { DOCKER_HOST: "tcp://192.0.2.1:2376" },
      { DOCKER_HOST: "unix:///run/user/1000/docker.sock" },
      { DOCKER_CONTEXT: "rootless" },
    ];
    for (const env of refused) {
      const result = runLauncher(["check"], { cwd: instance, env });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/DOCKER_(HOST|CONTEXT) names .*\/var\/run\/docker\.sock/);
      expect(dockerCalls()).toEqual([]);
    }
    const accepted: Record<string, string>[] = [
      { DOCKER_HOST: "unix:///var/run/docker.sock" },
      { DOCKER_HOST: "" },
      { DOCKER_CONTEXT: "default" },
    ];
    for (const env of accepted) {
      expect(runLauncher(["check"], { cwd: instance, env }).status).toBe(0);
      expect(dockerCalls()).toHaveLength(1);
    }
  });

  it("explains that an instance run from a source checkout has no release image", () => {
    writeCliImage(instance, "local");
    const result = runLauncher(["check"], { cwd: instance });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("runs from a source checkout");
    expect(result.stderr).toContain("pnpm openmapx");
    expect(dockerCalls()).toEqual([]);
  });

  // Frozen once released: a change here is a launcher interface change.
  it("exits with the CLI's exit status", () => {
    fakeDockerExits({ check: 7 });
    expect(runLauncher(["check"], { cwd: instance }).status).toBe(7);
    expect(dockerCalls()).toHaveLength(1);
  });

  // Frozen once released: a change here is a launcher interface change.
  it("exits with the status of a failed release cli-image and runs nothing more", () => {
    fakeDockerExits({ "release cli-image v1.0.0": 5 });
    const result = runLauncher(["--release", "v1.0.0", "check"], { cwd: instance });
    expect(result.status).toBe(5);
    expect(dockerCalls()).toHaveLength(1);
  });

  it("treats only --release <selector> as a release run", () => {
    runLauncher(["--release=v1.0.0", "check"], { cwd: instance });
    expect(dockerCalls()).toHaveLength(1);
    expect(dockerArgv().slice(-3)).toEqual([ENTRY, "--release=v1.0.0", "check"]);
  });

  // Frozen once released: a change here is a launcher interface change.
  it("runs as the owner of infra/docker/state when called as root, and refuses another user", () => {
    stateOwnedBy(instance, 1000, 1000);
    runLauncher(["check"], {
      cwd: instance,
      callerUid: 0,
      env: { OPENMAPX_ROOT_DIR: instance },
    });
    expect(dockerArgv()).toEqual(expect.arrayContaining(["--user", "1000:1000"]));
    const refused = runLauncher(["check"], { cwd: instance, callerUid: 1001 });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("Run openmapx as 1000 or root");
    expect(dockerCalls()).toEqual([]);
  });

  // Frozen once released: a change here is a launcher interface change.
  it("runs a found instance as root when it belongs to root or to the account that called sudo", () => {
    const nested = join(instance, "infra/docker");
    instanceOwnedBy(instance, 1000, 1000);
    for (const cwd of [instance, nested]) {
      const result = runLauncher(["check"], { cwd, callerUid: 0, env: { SUDO_UID: "1000" } });
      expect(result.stderr).toBe("");
      expect(dockerArgv()).toEqual(expect.arrayContaining(["--user", "1000:1000", IMG]));
    }
    instanceOwnedBy(instance, 0, 0);
    for (const env of [{}, { SUDO_UID: "1000" }] as Record<string, string>[]) {
      const result = runLauncher(["check"], { cwd: instance, callerUid: 0, env });
      expect(result.stderr).toBe("");
      expect(dockerArgv()).toEqual(expect.arrayContaining(["--user", "0:0", IMG]));
    }
  });

  // Frozen once released: a change here is a launcher interface change.
  it("refuses as root to take the image from a found instance another account controls", () => {
    const parts = ["", "infra", "infra/docker", "infra/docker/state"];
    const controls = [
      [1001, "drwxr-xr-x"],
      [1001, "lrwxrwxrwx"],
      [0, "drwxrwxrwx"],
      [0, "drwxrwxrwt"],
    ] as const;
    const cases = parts.flatMap((part) => controls.map((control) => [part, ...control] as const));
    for (const env of [{}, { SUDO_UID: "1000" }] as Record<string, string>[]) {
      for (const [part, uid, mode] of cases) {
        instanceOwnedBy(instance, 0, 0);
        ownedBy(join(instance, part), uid, uid, mode);
        const refused = runLauncher(["check"], {
          cwd: join(instance, "infra"),
          callerUid: 0,
          env,
        });
        expect(refused.status).not.toBe(0);
        expect(refused.stderr).toContain(`can change the instance directory ${instance}`);
        expect(refused.stderr).toContain(`OPENMAPX_ROOT_DIR=${instance} openmapx`);
        expect(dockerCalls()).toEqual([]);
        runLauncher(["check"], {
          cwd: home,
          callerUid: 0,
          env: { ...env, OPENMAPX_ROOT_DIR: instance },
        });
        expect(dockerCalls()).toHaveLength(1);
      }
    }
  });

  // Frozen once released: a change here is a launcher interface change.
  it("refuses as root to start an instance where another account could create one", () => {
    writeFileSync(launcher, launcherScriptFor(BOOTSTRAP_IMG));
    for (const [uid, mode] of [
      [1001, "drwxr-xr-x"],
      [0, "drwxrwxrwt"],
    ] as const) {
      ownedBy(emptyDir, uid, uid, mode);
      const refused = runLauncher(["check"], { cwd: emptyDir, callerUid: 0 });
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain(`can change the instance directory ${emptyDir}`);
    }
    expect(dockerCalls()).toEqual([]);
    ownedBy(emptyDir, 0, 0);
    expect(runLauncher(["check"], { cwd: emptyDir, callerUid: 0 }).stderr).toBe("");
    expect(dockerArgv()).toContain(BOOTSTRAP_IMG);
  });

  // Frozen once released: a change here is a launcher interface change.
  it("still dispatches the pinned CLI after a refused clear", async () => {
    const dir = emptyInstance();
    try {
      const release = releaseWith();
      await commitGeneration(dir, release);
      vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
      await expect(
        assertReleaseClearable({
          infraDir: join(dir, "infra/docker"),
          docker: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
        }),
      ).rejects.toThrow("source checkout");
      const result = runLauncher(["compose", "release", "--status"], {
        cwd: dir,
        callerUid: ownerOf(dir),
      });
      expect(result.status).toBe(0);
      expect(dockerArgv()).toContain(release.images.cli);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
      expect.arrayContaining([
        "-w",
        instance,
        "-e",
        `OPENMAPX_ROOT_DIR=${instance}`,
        "-e",
        `INIT_CWD=${nested}`,
      ]),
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

  describe("init", () => {
    let created: string;
    beforeEach(() => {
      writeFileSync(launcher, launcherScriptFor(BOOTSTRAP_IMG));
      created = join(base, "srv/new");
      mkdirSync(created);
    });

    // Frozen once released: a change here is a launcher interface change.
    it("runs init in the directory it names, from another working directory", () => {
      const uid = ownerOf(created);
      const gid = statSync(created).gid;
      const result = runLauncher(["init", created], { cwd: home, callerUid: uid });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      const argv = dockerArgv();
      expect(argv.filter((_arg, index) => argv[index - 1] === "-v")).toEqual([
        `${SOCKET}:${SOCKET}`,
        `${created}:${created}`,
        `${home}:${home}`,
      ]);
      expect(argv).toEqual(
        expect.arrayContaining(["--user", `${uid}:${gid}`, "-w", created, BOOTSTRAP_IMG]),
      );
      expect(environmentOf(argv)).toEqual({
        OPENMAPX_ROOT_DIR: created,
        OPENMAPX_LAUNCHER_VERSION: "1",
        OPENMAPX_LAUNCHER_IMAGE: BOOTSTRAP_IMG,
        INIT_CWD: home,
      });
      expect(argv.slice(-3)).toEqual([ENTRY, "init", created]);
    });

    // Frozen once released: a change here is a launcher interface change.
    it("takes the directory relative to the working directory, after any options", () => {
      const srv = join(base, "srv");
      runLauncher(["init", "--no-env", "new"], { cwd: srv, callerUid: ownerOf(created) });
      const argv = dockerArgv();
      expect(environmentOf(argv)).toEqual(
        expect.objectContaining({ OPENMAPX_ROOT_DIR: created, INIT_CWD: srv }),
      );
      expect(argv.slice(-4)).toEqual([ENTRY, "init", "--no-env", "new"]);
    });

    it("distinguishes setup option values from the new instance path", () => {
      const args = [
        "init",
        "--map",
        "openfreemap",
        "--search",
        "nl",
        "--routing",
        "local",
        "--region",
        "europe/netherlands",
        "--dry-run",
        created,
      ];
      const result = runLauncher(args, {
        cwd: home,
        callerUid: ownerOf(created),
        env: { OPENMAPX_ALLOWED_COUNTRIES: "AT" },
      });
      expect(result.status).toBe(0);
      const argv = dockerArgv();
      expect(environmentOf(argv).OPENMAPX_ROOT_DIR).toBe(created);
      expect(environmentOf(argv).OPENMAPX_ALLOWED_COUNTRIES).toBeUndefined();
      expect(argv.slice(-args.length)).toEqual(args);
    });

    // Frozen once released: a change here is a launcher interface change.
    it("resolves a relative directory physically, as the CLI does, from a symlinked working directory", () => {
      const physicalHome = join(base, "data/home/op");
      const physical = join(base, "data/srv/new");
      mkdirSync(physicalHome, { recursive: true });
      mkdirSync(physical, { recursive: true });
      symlinkSync(join(base, "data/home"), join(base, "linked"));
      const logical = join(base, "linked/op");
      // ../../srv/new is base/srv/new from the logical directory, base/data/srv/new from the physical one.
      runLauncher(["init", "../../srv/new"], {
        cwd: logical,
        callerUid: ownerOf(physical),
        env: { PWD: logical },
      });
      const env = environmentOf(dockerArgv());
      expect(env.OPENMAPX_ROOT_DIR).toBe(physical);
      expect(env.INIT_CWD).toBe(physicalHome);
      // A relative OPENMAPX_ROOT_DIR is resolved the same way.
      for (const args of [["init", "../../srv/new"], ["check"]]) {
        runLauncher(args, {
          cwd: logical,
          callerUid: ownerOf(physical),
          env: { PWD: logical, OPENMAPX_ROOT_DIR: "../../srv/new" },
        });
        expect(environmentOf(dockerArgv()).OPENMAPX_ROOT_DIR).toBe(physical);
      }
    });

    it("runs init in the directory it names, not in an instance found upward", () => {
      runLauncher(["init", created], { cwd: instance, callerUid: ownerOf(created) });
      expect(environmentOf(dockerArgv()).OPENMAPX_ROOT_DIR).toBe(created);
    });

    it("accepts OPENMAPX_ROOT_DIR naming the same directory and refuses another", () => {
      const uid = ownerOf(created);
      runLauncher(["init", created], {
        cwd: home,
        callerUid: uid,
        env: { OPENMAPX_ROOT_DIR: created },
      });
      expect(environmentOf(dockerArgv()).OPENMAPX_ROOT_DIR).toBe(created);
      const refused = runLauncher(["init", created], {
        cwd: home,
        callerUid: uid,
        env: { OPENMAPX_ROOT_DIR: instance },
      });
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain(`but OPENMAPX_ROOT_DIR names ${instance}`);
      expect(dockerCalls()).toEqual([]);
    });

    it("refuses a directory that does not exist yet and names how to create it", () => {
      const missing = join(base, "srv/missing");
      const result = runLauncher(["init", missing], { cwd: home });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`The directory ${missing} does not exist`);
      expect(result.stderr).toContain(`mkdir ${missing}`);
      expect(dockerCalls()).toEqual([]);
    });
  });

  it("refuses a cli-image that is not named by its digest", () => {
    writeCliImage(instance, "ghcr.io/openmapx/cli:main");
    const result = runLauncher(["check"], { cwd: instance });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("does not name an image by its digest");
    expect(dockerCalls()).toEqual([]);
  });

  // Frozen once released: a change here is a launcher interface change.
  it("runs an exact release through release cli-image without -t and passes OPENMAPX_LAUNCHER_RELEASE", () => {
    const releaseImage = `ghcr.io/openmapx/cli@sha256:${"b".repeat(64)}`;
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
      expect.arrayContaining([IMG, "--", "node", ENTRY, "release", "cli-image", "v1.0.0"]),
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
      ENTRY,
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
    fakeDockerAnswers({ "release cli-image v1.0.0": "ghcr.io/openmapx/cli:v1.0.0" });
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
  it.each([
    ["srv/openmapx", null],
    ["srv/openmapx/infra", null],
    ["home/op", null],
    ["", "/"],
    ["home/op", "/usr/local/bin"],
    ["home/op", "/root"],
    ["home/op", "/home"],
    ["home/op", "/var"],
  ])("agrees with launcherRunArgs for cwd /%s (pwd %s)", (relative, pwd) => {
    const cwd = relative ? join(base, relative) : "/";
    runLauncher(["check"], {
      cwd,
      ...(pwd && pwd !== "/" ? { pwd } : {}),
      env: { OPENMAPX_ROOT_DIR: instance },
    });
    const argv = dockerArgv();
    // The CLI rebuilds its context from the environment the script passed.
    const context = launcherContext(environmentOf(argv), {
      user: "1000:1000",
      dockerGid: 999,
      tty: false,
    }) as LauncherContext;
    // launcherRunArgs adds only "--pull=never" after "run"; the script's own run keeps Docker's default pull.
    expect(argv).toEqual(
      launcherRunArgs(context, { image: IMG, release: null, argv: ["check"] }).filter(
        (arg) => arg !== "--pull=never",
      ),
    );
  });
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
    expect(() => launcherScriptFor("ghcr.io/openmapx/cli:main")).toThrow(/digest/);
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

  describe("under the launcher", () => {
    beforeEach(() => {
      vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
      vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", IMG);
      vi.stubEnv("OPENMAPX_ROOT_DIR", instance);
      vi.stubEnv("INIT_CWD", home);
    });

    it("refuses a path outside the mounted directories and names the host's way to replace it", async () => {
      const errors = vi.mocked(console.error);
      const target = join(base, "usr-local-bin/openmapx");
      mkdirSync(join(base, "usr-local-bin"));
      writeFileSync(target, "old launcher\n");
      await run(["install", target]);
      expect(process.exitCode).toBe(1);
      expect(readFileSync(target, "utf8")).toBe("old launcher\n");
      expect(readdirSync(join(base, "usr-local-bin"))).toEqual(["openmapx"]);
      expect(errors.mock.calls.flat().join("\n")).toContain(REPLACE_COMMAND);
    });

    it("refuses a directory the instance's owner cannot write", async () => {
      if (process.getuid?.() === 0) return;
      const locked = join(home, "locked");
      mkdirSync(locked);
      chmodSync(locked, 0o555);
      try {
        await run(["install", join(locked, "openmapx")]);
        expect(process.exitCode).toBe(1);
        expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain(REPLACE_COMMAND);
        expect(readdirSync(locked)).toEqual([]);
      } finally {
        chmodSync(locked, 0o755);
      }
    });

    it("installs into the working directory, resolving a relative path against it", async () => {
      await run(["install", "openmapx"]);
      expect(process.exitCode).toBeUndefined();
      expect(readFileSync(join(home, "openmapx"), "utf8")).toBe(launcherScriptFor(IMG));
    });

    it("installs into the instance directory", async () => {
      await run(["install", join(instance, "openmapx")]);
      expect(process.exitCode).toBeUndefined();
      expect(statSync(join(instance, "openmapx")).mode & 0o777).toBe(0o755);
    });

    it("refuses a relative path when the working directory is not reachable", async () => {
      vi.stubEnv("INIT_CWD", undefined);
      await run(["install", "openmapx"]);
      expect(process.exitCode).toBe(1);
      expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain(
        "not reachable inside the launcher's container",
      );
    });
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
