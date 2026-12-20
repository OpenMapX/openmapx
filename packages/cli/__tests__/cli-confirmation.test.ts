import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerBackupCommands } from "../src/commands/backup";
import { registerComposeCommands } from "../src/commands/compose";
import { registerDataCommands } from "../src/commands/data";
import * as docker from "../src/lib/docker";
import * as host from "../src/lib/host-effect";
import * as world from "../src/lib/openfreemap";
import * as paths from "../src/lib/paths";

let root: string;
const originalExit = process.exitCode;
const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-confirm-"));
  mkdirSync(join(root, "infra/docker/data"), { recursive: true });
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  vi.spyOn(globalThis, "fetch").mockRejectedValue(Error("offline"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw Error(`exit:${code}`);
  });
  vi.spyOn(host, "leasedHostEffect").mockImplementation(async (_kind, _target, run) => run());
  vi.spyOn(docker, "dockerComposeStream").mockResolvedValue(0);
  vi.spyOn(world, "manageWorld").mockResolvedValue("pruned");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = originalExit;
  if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
  else Reflect.deleteProperty(process.stdin, "isTTY");
  rmSync(root, { recursive: true, force: true });
});

function run(command: string) {
  const program = new Command().exitOverride();
  registerDataCommands(program);
  registerBackupCommands(program);
  registerComposeCommands(program);
  return program.parseAsync(command.split(" "), { from: "user" });
}

it.each([
  "compose down --volumes",
  "backup restore weekly --stop-running",
  "backup delete weekly",
  "backup prune",
  "data clean all",
  "data source remove demo",
  "data openfreemap prune --previous",
  "data openfreemap prune --staged",
])("refuses %s before touching host state without a terminal", async (command) => {
  const repo = vi.spyOn(paths, "repoPaths");
  await run(command);
  expect(process.exitCode).toBe(1);
  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining("Re-run with --yes to confirm."),
  );
  expect(repo).not.toHaveBeenCalled();
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(host.leasedHostEffect).not.toHaveBeenCalled();
  expect(world.manageWorld).not.toHaveBeenCalled();
});

it.each(["previous", "staged"])("prunes the %s basemap when confirmed", async (slot) => {
  await run(`data openfreemap prune --${slot} --yes`);
  expect(world.manageWorld).toHaveBeenCalledWith(
    join(root, "infra/docker/data"),
    slot,
    expect.anything(),
  );
});

it("cleans local data when confirmed", async () => {
  mkdirSync(join(root, "services/data-manager"), { recursive: true });
  writeFileSync(
    join(root, "services/data-manager/service.json"),
    JSON.stringify({
      id: "data-manager",
      name: "Test",
      version: "1.0.0",
      quality: "built-in",
      container: { image: "t/x", tag: "latest", expose: [80] },
      provides: ["osm-data"],
      produces: [{ type: "osm-pbf", sourceDir: "data/osm" }],
    }),
  );
  const file = join(root, "infra/docker/data/osm/example");
  const unrelated = join(root, "infra/docker/data/example");
  mkdirSync(join(root, "infra/docker/data/osm"));
  writeFileSync(file, "test");
  writeFileSync(unrelated, "test");
  await run("data clean all --yes");
  expect(existsSync(file)).toBe(false);
  expect(existsSync(unrelated)).toBe(true);
});
it.each([
  ["compose down", ["down"]],
  ["compose down --volumes --yes", ["down", "-v"]],
] as const)("runs %s", async (command, args) => {
  await expect(run(command)).rejects.toThrow("exit:0");
  expect(docker.dockerComposeStream).toHaveBeenCalledWith(args);
});
