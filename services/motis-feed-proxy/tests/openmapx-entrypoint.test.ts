import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = join(import.meta.dirname, "..", "scripts", "openmapx-entrypoint.sh");
const manifest = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "service.json"), "utf8"),
) as {
  container: { entrypoint: string[]; command: string[] };
  bindMounts: { source: string; target: string; readOnly: boolean }[];
};

/** Stands in for nginx: `-t` exits with the status in the `validation` file, every call is logged. */
const FAKE_NGINX = `#!/bin/sh
echo "nginx $*" >>"$FAKE_LOG"
if [ "$1" = -t ]; then exit "$(cat "$FAKE_DIR/validation")"; fi
exit 0
`;
/** Stands in for the image's entrypoint: records its arguments and runs as nginx's master would. */
const FAKE_STOCK = `#!/bin/sh
echo "stock $*" >>"$FAKE_LOG"
echo $$ >"$FAKE_DIR/nginx.pid"
while :; do sleep 0.05; done
`;

let root: string, control: string, config: string, log: string, child: ChildProcess | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-feed-proxy-"));
  control = join(root, "control");
  config = join(root, "default.conf");
  log = join(root, "calls.log");
  mkdirSync(control);
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "nginx"), FAKE_NGINX, { mode: 0o700 });
  writeFileSync(join(root, "stock"), FAKE_STOCK, { mode: 0o700 });
  writeFileSync(join(root, "validation"), "0");
  writeFileSync(config, "server { listen 80; }\n");
  writeFileSync(log, "");
  child = spawn("/bin/sh", [script, "nginx", "-g", "daemon off;"], {
    env: {
      PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
      OPENMAPX_FEED_PROXY_CONTROL: control,
      OPENMAPX_FEED_PROXY_CONFIG: config,
      OPENMAPX_FEED_PROXY_PID_FILE: join(root, "nginx.pid"),
      OPENMAPX_FEED_PROXY_STOCK_ENTRYPOINT: join(root, "stock"),
      OPENMAPX_FEED_PROXY_POLL_SECONDS: "0.05",
      FAKE_LOG: log,
      FAKE_DIR: root,
    },
    stdio: "ignore",
    // Its own process group, so the request loop ends with it as in a container.
    detached: true,
  });
});
afterEach(() => {
  if (child?.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  rmSync(root, { recursive: true, force: true });
});

const digest = () => createHash("sha256").update(readFileSync(config)).digest("hex");
function ask(line: string) {
  writeFileSync(join(control, "reload.request.tmp"), line);
  renameSync(join(control, "reload.request.tmp"), join(control, "reload.request"));
}
const calls = () =>
  readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("nginx"));
function answer(): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(join(control, "reload.result"), "utf8"));
  } catch {
    return undefined;
  }
}
const answered = (id: string) =>
  expect.poll(answer, { timeout: 10_000, interval: 20 }).toMatchObject({ version: 1, id });
const idle = () => new Promise((resolve) => setTimeout(resolve, 400));

describe("the feed proxy entrypoint", () => {
  it("is the container's entrypoint and shares only the control directory with data-manager", () => {
    expect(manifest.container.entrypoint).toEqual([
      "/bin/sh",
      "/opt/openmapx/openmapx-entrypoint.sh",
    ]);
    expect(manifest.container.command).toEqual(["nginx", "-g", "daemon off;"]);
    expect(manifest.bindMounts).toEqual([
      {
        source: "scripts/openmapx-entrypoint.sh",
        target: "/opt/openmapx/openmapx-entrypoint.sh",
        readOnly: true,
      },
      { source: "@infra:data/motis-feed-proxy/control", target: "/control", readOnly: false },
    ]);
  });

  it("runs the image's entrypoint with its arguments", async () => {
    await expect
      .poll(() => readFileSync(log, "utf8"), { timeout: 10_000 })
      .toContain("stock nginx -g daemon off;\n");
  });

  it("validates, then reloads, the configuration a request names, once per id", async () => {
    ask(`run-1 ${digest()}\n`);
    await answered("run-1");
    expect(answer()).toEqual({
      version: 1,
      id: "run-1",
      digest: digest(),
      outcome: "reloaded",
      validationExitCode: 0,
    });
    await idle();
    expect(calls()).toEqual(["nginx -t", "nginx -s reload"]);
    ask(`run-2 ${digest()}\n`);
    await answered("run-2");
    expect(calls()).toEqual(["nginx -t", "nginx -s reload", "nginx -t", "nginx -s reload"]);
  });

  it("reports a configuration nginx refuses and does not reload it", async () => {
    writeFileSync(join(root, "validation"), "1");
    ask(`bad-1 ${digest()}\n`);
    await answered("bad-1");
    expect(answer()).toMatchObject({ outcome: "invalid", validationExitCode: 1 });
    await idle();
    expect(calls()).toEqual(["nginx -t"]);
  });

  it("neither validates nor reloads when it sees another configuration than the request names", async () => {
    const requested = digest();
    writeFileSync(config, "server { listen 81; }\n");
    ask(`stale-1 ${requested}\n`);
    await answered("stale-1");
    expect(answer()).toEqual({
      version: 1,
      id: "stale-1",
      digest: digest(),
      outcome: "stale",
      validationExitCode: null,
    });
    expect(calls()).toEqual([]);
  });

  it.each([
    ["a command", `x;touch${"$"}{IFS}pwned ${"0".repeat(64)}\n`],
    ["a substitution", `$(touch pwned) ${"0".repeat(64)}\n`],
    ["a path", `../../etc/passwd ${"0".repeat(64)}\n`],
    ["a short digest", "run-1 abc123\n"],
    ["an upper-case digest", `run-1 ${"A".repeat(64)}\n`],
    ["a third field", `run-1 ${"0".repeat(64)} nginx\n`],
    ["an overlong id", `${"a".repeat(65)} ${"0".repeat(64)}\n`],
    ["nothing", "\n"],
  ])("ignores a request holding %s", async (_name, line) => {
    await expect.poll(() => existsSync(join(root, "nginx.pid")), { timeout: 10_000 }).toBe(true);
    ask(line);
    await idle();
    expect(answer()).toBeUndefined();
    expect(calls()).toEqual([]);
    expect(existsSync(join(root, "pwned"))).toBe(false);
  });
});
