import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dockerCompose,
  dockerComposeStream,
  dockerRun,
  runningComposeServices,
  runningComposeServicesStrict,
} from "../src/lib/docker";
import { releaseResolutionDocker } from "../src/lib/release";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-docker-results-"));
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "infra/docker"), { recursive: true });
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  vi.stubEnv("PATH", join(root, "bin"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function docker(script: string): void {
  const path = join(root, "bin", "docker");
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

describe("the exit code of a docker command", () => {
  const commands: Array<[string, () => Promise<number>]> = [
    ["dockerCompose", async () => (await dockerCompose(["ps"])).exitCode],
    ["dockerRun", async () => (await dockerRun(["alpine"])).exitCode],
    ["dockerComposeStream", () => dockerComposeStream(["ps"])],
  ];

  it.each(commands)("%s reports the command's own code", async (_name, run) => {
    docker("exit 7");
    expect(await run()).toBe(7);
  });

  it.each(commands)("%s reports a killed command as a shell does", async (_name, run) => {
    docker("kill -TERM $$");
    expect(await run()).toBe(143);
  });

  it.each(commands)("%s reports a command that could not start as failed", async (_name, run) => {
    expect(await run()).toBe(1);
  });

  it("fails a release lookup whose command was killed", async () => {
    docker("kill -TERM $$");
    await expect(releaseResolutionDocker()(["ps"])).rejects.toThrow("exit 143");
  });
});

describe.each([
  ["runningComposeServices", runningComposeServices],
  ["runningComposeServicesStrict", runningComposeServicesStrict],
])("%s", (_name, running) => {
  it("reads a deployment that lacks one of the services", async () => {
    // Compose rejects a service name the current configuration does not define.
    docker(`case "$*" in *osrm*) echo "no such service: osrm" >&2; exit 1;; esac
echo valhalla; echo api`);
    expect(await running(["osrm", "valhalla"])).toEqual(["valhalla"]);
  });

  it("fails when Docker cannot say what runs", async () => {
    docker("exit 1");
    await expect(running(["osrm"])).rejects.toThrow();
  });
});
