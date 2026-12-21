import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentStoreLeases,
  localLeases,
  provisionControlDirectories,
} from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerDataCommands } from "../src/commands/data";
import { dockerCompose, dockerComposeStream } from "../src/lib/docker";
import { currentHostLease } from "../src/lib/host-effect";

vi.mock("../src/lib/docker", async (original) => ({
  ...(await original<typeof import("../src/lib/docker")>()),
  dockerCompose: vi.fn(),
  dockerComposeStream: vi.fn(),
  dockerDaemonReachable: async () => true,
}));

const revision = `cfg1_${"r".repeat(43)}`;
const digest = "d".repeat(64);
let root: string, infra: string, approval: string, state: string;
const command = (...args: string[]) => {
  const program = new Command().exitOverride();
  registerDataCommands(program);
  return program.parseAsync(["data", "activate-valhalla", ...args], { from: "user" });
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-activation-"));
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  vi.stubEnv("POSTGRES_PASSWORD", "p".repeat(26));
  vi.stubEnv("BETTER_AUTH_SECRET", "s".repeat(40));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(root, "services"));
  infra = join(root, "infra/docker");
  const generation = join(infra, services.CONFIGURATION_GENERATIONS, revision);
  mkdirSync(generation, { recursive: true, mode: 0o700 });
  symlinkSync(`generations/${revision}`, join(infra, services.CURRENT_CONFIGURATION));
  provisionControlDirectories(infra);
  writeFileSync(
    join(generation, "docker-compose.generated.hardlinks.json"),
    JSON.stringify([
      {
        source: "data/osm",
        target: "data/valhalla/osm-pbf",
        consumerService: "valhalla",
        dataType: "osm-pbf",
      },
    ]),
    { mode: 0o600 },
  );
  mkdirSync(join(infra, "data/osm"), { recursive: true });
  mkdirSync(join(infra, "data/valhalla/osm-pbf"), { recursive: true });
  writeFileSync(join(infra, "data/osm/road.pbf"), "B");
  linkSync(join(infra, "data/osm/road.pbf"), join(infra, "data/valhalla/osm-pbf/road.pbf"));
  state = "exited";
  approval = `${Date.now() + 60_000}.${digest}`;
  vi.mocked(dockerCompose)
    .mockReset()
    .mockImplementation(async (args) => {
      const stdout =
        args[0] === "ps"
          ? state
          : JSON.stringify({
              approval: `${args.at(-1)}.${digest}`,
              files: ["road.pbf"],
              previous: "none",
              startedAt: null,
              minimum: 1,
              available: 2,
            });
      return { exitCode: 0, stdout, stderr: "" };
    });
  vi.mocked(dockerComposeStream).mockReset().mockResolvedValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("previews without a lease, then runs the exact stopped graph once under host ownership", async () => {
  await command();
  expect(vi.mocked(console.log).mock.calls.flat().join(" ")).toMatch(/--approve \d+\.d{64}/);
  expect(dockerComposeStream).not.toHaveBeenCalled();
  vi.mocked(dockerComposeStream).mockImplementation(async (args) => {
    const release = await services.acquireConfigurationOwnership(infra);
    release();
    const lease = currentHostLease();
    expect(lease?.targets).toEqual(["valhalla"]);
    expect(args).toEqual([
      "run",
      "--rm",
      "--no-deps",
      "--pull",
      "never",
      "-T",
      "valhalla",
      "activate-streets",
      revision,
      approval,
      String(lease?.owner.deadlineAt),
    ]);
    return 0;
  });
  await command("--approve", approval);
  expect(dockerComposeStream).toHaveBeenCalledOnce();
  expect(localLeases(agentStoreLeases(infra, "host-cli"))?.listSync()).toHaveLength(0);
});

it.each(["running", "restarting", "paused", "unknown"])(
  "refuses a %s consumer",
  async (observed) => {
    state = observed;
    await expect(command("--approve", approval)).rejects.toThrow(/stop valhalla/);
    expect(dockerComposeStream).not.toHaveBeenCalled();
  },
);

it("refuses stale approval, expired approval and mismatched links before building", async () => {
  await expect(command("--approve", approval.replace(digest, "a".repeat(64)))).rejects.toThrow(
    /changed/,
  );
  await expect(command("--approve", `1000000000000.${digest}`)).rejects.toThrow(/expired/);
  writeFileSync(join(infra, "data/osm/new.pbf"), "C");
  await expect(command("--approve", approval)).rejects.toThrow(/data link/);
  expect(dockerComposeStream).not.toHaveBeenCalled();
});

it("retains the target when the activation reply is lost", async () => {
  vi.mocked(dockerComposeStream).mockResolvedValue(137);
  await expect(command("--approve", approval)).rejects.toThrow(/unknown/);
  expect(localLeases(agentStoreLeases(infra, "host-cli"))?.listSync()).toMatchObject([
    { targets: ["valhalla"], state: "recovery_required" },
  ]);
});
