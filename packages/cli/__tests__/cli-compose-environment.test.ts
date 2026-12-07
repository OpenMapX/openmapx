import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { dockerCompose, dockerComposeStream } from "../src/lib/docker";

const root = mkdtempSync(join(tmpdir(), "openmapx-cli-compose-env-"));
const infraDir = join(root, "infra", "docker");
mkdirSync(infraDir, { recursive: true });

const calls: Array<{ args: string[]; options: Record<string, unknown> }> = [];

vi.mock("../src/lib/paths", () => ({
  repoPaths: () => ({ root, infraDir, composePath: join(infraDir, "missing.yml") }),
}));
vi.mock("execa", async (original) => ({
  ...(await original<typeof import("execa")>()),
  execa: vi.fn(async (name: string, args: string[], options: Record<string, unknown>) => {
    if (name !== "docker") throw Error("Unexpected external process");
    calls.push({ args, options });
    return { stdout: "", stderr: "", exitCode: 0 };
  }),
}));

beforeEach(() => {
  calls.length = 0;
  vi.stubEnv("PATH", "/usr/bin:/bin");
  vi.stubEnv("HOME", "/home/operator");
  vi.stubEnv("DOCKER_HOST", "unix:///run/docker.sock");
  vi.stubEnv("DOMAIN", "inherited.example");
  vi.stubEnv("POSTGRES_PASSWORD", "inherited");
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("runs Compose with only the variables Compose needs and nothing inherited", async () => {
  await dockerCompose(["ps"]);
  await dockerComposeStream(["up", "-d"]);
  expect(calls).toHaveLength(2);
  for (const { args, options } of calls) {
    expect(args[0]).toBe("compose");
    expect(options.extendEnv).toBe(false);
    expect(options.env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/home/operator",
      DOCKER_HOST: "unix:///run/docker.sock",
    });
  }
});
