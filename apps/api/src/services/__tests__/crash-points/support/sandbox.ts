/** Runs a process the way its container would: in private mount and PID
 * namespaces, with each bind mount of its container at the container path, as
 * the container's user and groups. Killing it kills everything it started, as
 * killing a container does. Linux with passwordless sudo only; this is what
 * lets an entrypoint that reads `/data` or `/run/secrets/...` run unmodified
 * outside Docker. */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface BindMount {
  source: string;
  target: string;
  readOnly: boolean;
}

/** The user, primary group and supplementary groups a process runs as. */
export interface ContainedIdentity {
  uid: number;
  gid: number;
  groups: readonly number[];
}

export interface ContainedProcess {
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly started: Promise<void>;
  readonly output: () => string;
  readonly stdout: () => string;
  readonly stderr: () => string;
  /** The identity it was started with. */
  readonly identity: ContainedIdentity;
  /** SIGKILL ends the whole namespace; SIGTERM goes to its first process. */
  kill(signal?: "SIGKILL" | "SIGTERM"): void;
}

/**
 * The identity of a container's process, as Docker gives it: the container's
 * user and group, with that group and each `--group-add` group, once, as its
 * supplementary groups.
 */
export function containedIdentity(user: {
  uid: number;
  gid: number;
  groups: readonly number[];
}): ContainedIdentity {
  return { uid: user.uid, gid: user.gid, groups: [...new Set([user.gid, ...user.groups])] };
}

/** Where a container finds the Docker daemon's socket. */
const DOCKER_SOCKET = "/var/run/docker.sock";
/** Directories that hold the host's Docker socket. Mounting one elsewhere, or
 * anything over one, would bypass the socket's stand-in. */
const SOCKET_DIRECTORIES = new Set(["/", "/var", "/var/run", "/run"]);

/** Directories outside the host's own tree under which container paths live.
 * Each gets an empty tmpfs inside the namespace so nothing leaks to the host. */
const ANCHORS = [
  "/data",
  "/config",
  "/secrets",
  "/app",
  "/run/secrets",
  "/run/openmapx",
  "/var/lib/openmapx",
  "/home/node",
];

let anchorsPrepared = false;

export function sandboxAvailable(): string | undefined {
  if (process.platform !== "linux")
    return "the crash-point roles run in Linux namespaces; use the documented Linux container";
  if (spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status !== 0)
    return "the crash-point roles need passwordless sudo to create namespaces";
  return undefined;
}

function prepareAnchors() {
  if (anchorsPrepared) return;
  const missing = ANCHORS.filter((path) => !existsSync(path));
  if (missing.length) {
    const result = spawnSync("sudo", ["-n", "mkdir", "-p", ...missing], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`Cannot create mount anchors: ${result.stderr}`);
  }
  anchorsPrepared = true;
}

function anchorOf(target: string): string | undefined {
  return ANCHORS.filter((anchor) => target === anchor || target.startsWith(`${anchor}/`)).sort(
    (a, b) => b.length - a.length,
  )[0];
}

/** Node's `--env-file` keeps single- or backtick-quoted values verbatim; double
 * quotes would only expand `\n` and leave escaped quotes escaped. */
function envFileValue(value: string): string {
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes("`")) return `\`${value}\``;
  throw new Error("An environment value holds both quote characters");
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** The files Docker bind-mounts into every container from the container's own
 * directory, by their path in the container. */
export const CONTAINER_IDENTITY_FILES = {
  hostname: "/etc/hostname",
  hosts: "/etc/hosts",
  "resolv.conf": "/etc/resolv.conf",
} as const;

const OFFLINE_RESOLVER = "nameserver 127.0.0.1\noptions timeout:1 attempts:1\n";
const OFFLINE_HOSTS = "127.0.0.1 localhost\n::1 localhost\n";

/**
 * A container's identity files, as Docker keeps them in
 * `…/containers/<id>/`: its hostname, the first 12 digits of its id, and
 * hosts and resolv.conf, here offline ones. `directory` must end in
 * `containers/<id>`: a process finds its container's id in the mount roots of
 * these files (`ownContainerId` in the CLI).
 */
export function writeContainerIdentity(directory: string, id: string): void {
  if (!/^[a-f0-9]{64}$/.test(id) || !directory.endsWith(`/containers/${id}`))
    throw new Error(`A container's identity directory must be …/containers/<id>: ${directory}`);
  mkdirSync(directory, { recursive: true, mode: 0o755 });
  const hostname = id.slice(0, 12);
  writeFileSync(join(directory, "hostname"), `${hostname}\n`, { mode: 0o644 });
  writeFileSync(join(directory, "hosts"), `${OFFLINE_HOSTS}127.0.0.1 ${hostname}\n`, {
    mode: 0o644,
  });
  writeFileSync(join(directory, "resolv.conf"), OFFLINE_RESOLVER, { mode: 0o644 });
}

/** The shell program run as root inside the new namespaces before the process. */
export function mountProgram(
  binds: readonly BindMount[],
  workDir: string,
  identity?: string,
): string {
  const lines = ["set -e"];
  const anchors = new Set<string>();
  for (const bind of binds) {
    const anchor = anchorOf(bind.target);
    if (anchor) anchors.add(anchor);
  }
  for (const anchor of [...anchors].sort((a, b) => a.length - b.length))
    lines.push(`mount -t tmpfs -o mode=0755 tmpfs ${quote(anchor)}`);
  // Roles reach Docker only through the shim. The socket path a container
  // binds must exist, but never leads to a real daemon from inside: it holds
  // an inert stand-in, an empty file nothing listens on, with the group of the
  // host's socket. A launcher's CLI passes that group on to a re-execution
  // (`--group-add`), as the launcher script on the host passed the socket's.
  const standIn = join(workDir, "docker-socket-stand-in");
  lines.push(
    `[ -e ${quote(DOCKER_SOCKET)} ] || touch ${quote(DOCKER_SOCKET)}`,
    `socket_gid=$(stat -L -c %g ${quote(DOCKER_SOCKET)})`,
    `: > ${quote(standIn)}`,
    `chown 0:"$socket_gid" ${quote(standIn)}`,
    `chmod 0640 ${quote(standIn)}`,
    `mount --bind ${quote(standIn)} ${quote(DOCKER_SOCKET)}`,
  );
  if (identity) {
    // A container's own identity files, and no others. Mounts this namespace
    // inherited from another container's directory (an enclosing container's
    // identity files, the daemon's per-container shm mounts on a Docker host)
    // and whatever else is mounted at those paths are unmounted first, in this
    // private namespace only, so the process finds its own container's id and
    // each path has exactly one mount, as Docker gives a container. Offline
    // as below.
    lines.push(
      "cut -d' ' -f4,5 /proc/self/mountinfo | grep -E '/containers/[0-9a-f]{64}(/|$)' | cut -d' ' -f2 | sort -r | while IFS= read -r inherited; do umount -l \"$inherited\" 2>/dev/null || true; done",
    );
    for (const [file, target] of Object.entries(CONTAINER_IDENTITY_FILES))
      lines.push(
        `while umount ${quote(target)} 2>/dev/null; do :; done`,
        `mount --bind ${quote(join(identity, file))} ${quote(target)}`,
      );
  } else {
    // Offline: names other than localhost never resolve (the only nameserver
    // is a closed loopback port), so no role reaches a host outside the test.
    const resolver = join(workDir, "offline-resolv.conf");
    const hosts = join(workDir, "offline-hosts");
    writeFileSync(resolver, OFFLINE_RESOLVER, { mode: 0o644 });
    writeFileSync(hosts, OFFLINE_HOSTS, { mode: 0o644 });
    lines.push(
      `mount --bind ${quote(resolver)} /etc/resolv.conf`,
      `mount --bind ${quote(hosts)} /etc/hosts`,
    );
  }
  // Outermost first so a nested mount lands on top of its parent.
  const ordered = [...binds].sort((a, b) => a.target.length - b.target.length);
  const socketDirectory = (path: string) => SOCKET_DIRECTORIES.has(path.replace(/\/+$/, "") || "/");
  for (const bind of ordered) {
    if (socketDirectory(bind.source) || socketDirectory(bind.target))
      throw new Error(
        `A contained process cannot mount ${bind.source} at ${bind.target}: the host's Docker socket would be reachable`,
      );
    // The socket path keeps its stand-in, whatever a container mounts there.
    if (bind.target === DOCKER_SOCKET) continue;
    // A container mounts the host directory at its own path; it is already
    // there. Its read-only flag is not reproduced, because the writable state
    // directories mounted inside it would inherit it.
    if (bind.source === bind.target) continue;
    const isDirectory = spawnSync("test", ["-d", bind.source]).status === 0;
    if (isDirectory) lines.push(`mkdir -p ${quote(bind.target)}`);
    else
      lines.push(
        `mkdir -p ${quote(dirname(bind.target))}`,
        `[ -e ${quote(bind.target)} ] || touch ${quote(bind.target)}`,
      );
    lines.push(`mount --bind ${quote(bind.source)} ${quote(bind.target)}`);
    if (bind.readOnly) lines.push(`mount -o remount,bind,ro ${quote(bind.target)}`);
  }
  return lines.join("\n");
}

export function launchContained(options: {
  input?: Buffer;
  name: string;
  workDir: string;
  argv: readonly string[];
  env: Record<string, string>;
  binds: readonly BindMount[];
  uid: number;
  gid: number;
  groups: readonly number[];
  cwd: string;
  /** A container's identity directory (`writeContainerIdentity`), whose files
   * replace the offline hosts and resolver at their container paths. */
  identity?: string;
}): ContainedProcess {
  prepareAnchors();
  const envFile = join(options.workDir, `${options.name}.env`);
  writeFileSync(
    envFile,
    Object.entries(options.env)
      .map(([key, value]) => `${key}=${envFileValue(value)}`)
      .join("\n"),
    { mode: 0o600 },
  );
  const [executable, ...rest] = options.argv as [string, ...string[]];
  const user = containedIdentity(options);
  const inner = [
    mountProgram(options.binds, options.workDir, options.identity),
    `cd ${quote(options.cwd)}`,
    `exec setpriv --reuid=${user.uid} --regid=${user.gid} --groups=${user.groups.join(",")} -- env -i ${quote(executable)} --env-file=${quote(envFile)} ${rest.map(quote).join(" ")}`,
  ].join("\n");
  // The outer shell reports its pid, then becomes unshare: that pid is the
  // namespace's parent, whose death takes the whole namespace with it.
  const child = spawn(
    "sudo",
    [
      "-n",
      "sh",
      "-c",
      'echo "crash-point-namespace-parent=$$" >&2; exec unshare --mount --pid --fork --kill-child=SIGKILL --mount-proc --propagation private sh -c "$1"',
      "sh",
      inner,
    ],
    { stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"] },
  );
  if (options.input) child.stdin?.end(options.input);
  let output = "";
  let stdout = "";
  let stderr = "";
  let parent = 0;
  const startedSignal = Promise.withResolvers<void>();
  // The live log survives a run the test runner kills before cleanup.
  const liveLog = join(options.workDir, `${options.name}.log`);
  const append = (chunk: string) => {
    output += chunk;
    if (output.length > 512 * 1024) output = output.slice(-256 * 1024);
    try {
      appendFileSync(liveLog, chunk);
    } catch {
      // Output that arrives after the host directory is gone is not kept.
    }
  };
  child.stdout?.on("data", (chunk: Buffer) => {
    append(chunk.toString("utf8"));
    if (stdout.length < 64 * 1024 * 1024) stdout += chunk.toString("utf8");
  });
  let pending = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    let text = chunk.toString("utf8");
    if (!parent) {
      // The first stderr line is the namespace parent's pid, not the process's output.
      pending += text;
      const match = /^crash-point-namespace-parent=(\d+)\n/.exec(pending);
      if (!match) return;
      parent = Number(match[1]);
      startedSignal.resolve();
      text = pending.slice(match[0].length);
    }
    append(text);
    if (stderr.length < 1024 * 1024) stderr += text;
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => {
      startedSignal.resolve();
      if (!parent && pending) append(pending);
      resolve({ code, signal });
    });
  });
  const started = startedSignal.promise;
  let ended = false;
  void exited.then(() => {
    ended = true;
  });
  return {
    exited,
    started,
    identity: user,
    output: () => output,
    stdout: () => stdout,
    stderr: () => stderr,
    kill(signal = "SIGKILL") {
      if (!parent || ended) return;
      // The namespace's first process is unshare's only child. Its parent-death
      // signal does not survive the change of user, so it is signalled itself:
      // when it dies, the kernel ends every process of its PID namespace.
      const first = spawnSync("pgrep", ["-P", String(parent)], { encoding: "utf8" })
        .stdout.trim()
        .split("\n")[0];
      if (first)
        spawnSync("sudo", ["-n", "kill", signal === "SIGKILL" ? "-KILL" : "-TERM", first], {
          stdio: "ignore",
        });
      else if (signal === "SIGKILL")
        spawnSync("sudo", ["-n", "kill", "-KILL", String(parent)], { stdio: "ignore" });
    },
  };
}
