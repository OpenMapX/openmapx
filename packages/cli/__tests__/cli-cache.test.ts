import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { execa } from "execa";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerCacheCommands } from "../src/commands/cache";
import { dockerCompose } from "../src/lib/docker";

vi.mock("../src/lib/docker", () => ({ dockerCompose: vi.fn() }));

const PASSWORD = "p".repeat(24);
const SECRET = "/run/secrets/redis-password";
let container: string;

/** A `redis-cli` that records its password and arguments and answers with one key. */
const REDIS_CLI = `#!/bin/sh
{ printf 'auth=%s\\n' "\${REDISCLI_AUTH-unset}"; printf 'arg=%s\\n' "$@"; } >>"$RECORD"
case " $* " in *" --scan "*) echo int:geocoding:a ;; *) echo 1 ;; esac
`;

beforeEach(() => {
  container = mkdtempSync(join(tmpdir(), "openmapx-cache-"));
  writeFileSync(join(container, "redis-cli"), REDIS_CLI);
  chmodSync(join(container, "redis-cli"), 0o755);
  // Runs the command that the service's container would run, with its secret file in `container`.
  vi.mocked(dockerCompose)
    .mockReset()
    .mockImplementation(async (args) => {
      expect(args.slice(0, 3)).toEqual(["exec", "-T", "redis"]);
      const [command = "", ...rest] = args
        .slice(3)
        .map((arg) => arg.replaceAll(SECRET, join(container, "password")));
      const result = await execa(command, rest, {
        env: { PATH: `${container}:${process.env.PATH}`, RECORD: join(container, "record") },
        reject: false,
      });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode ?? 1 };
    });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(container, { recursive: true, force: true });
});

async function cache(...args: string[]): Promise<string> {
  const program = new Command();
  registerCacheCommands(program);
  await program.parseAsync(["cache", ...args], { from: "user" });
  return readFileSync(join(container, "record"), "utf8");
}

it("signs in with the service's password and keeps it out of host arguments and output", async () => {
  writeFileSync(join(container, "password"), `${PASSWORD}\n`);
  const record = await cache("clear", "geocoding");
  expect(record.match(/^auth=.*$/gm)).toEqual([`auth=${PASSWORD}`, `auth=${PASSWORD}`]);
  expect(record).toContain("arg=del\narg=int:geocoding:a\n");
  const visible = [
    vi.mocked(dockerCompose).mock.calls,
    vi.mocked(console.log).mock.calls,
    vi.mocked(console.error).mock.calls,
  ];
  expect(JSON.stringify(visible)).not.toContain(PASSWORD);
});

it("works without a configured password", async () => {
  expect(await cache("list")).toContain("auth=unset\n");
});

it("passes the pattern as one argument that no shell interprets", async () => {
  const pattern = `int:$(touch ${join(container, "injected")})"; 'x y:*`;
  expect(await cache("clear", pattern, "--dry-run")).toContain(`arg=--pattern\narg=${pattern}\n`);
  expect(existsSync(join(container, "injected"))).toBe(false);
});
