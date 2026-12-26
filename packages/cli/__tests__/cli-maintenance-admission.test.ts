import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rootLeaseAdmission } from "@openmapx/core/build-artifacts";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { heldTargets } from "../../core/src/build-artifacts/__fixtures__/held-targets";
import { ownedServiceHost } from "../../core/src/build-artifacts/__fixtures__/owned-service-host";
import { registerDataCommands } from "../src/commands/data";
import { registerServicesCommands } from "../src/commands/services";
import { withHostTargets } from "../src/lib/host-effect";
import * as world from "../src/lib/openfreemap";
import * as builds from "../src/lib/service-builds";
import * as tachyon from "../src/lib/tachyon";

// These tests refuse held targets; none waits for a holder to finish.
rootLeaseAdmission.waitMs = 250;

it.each([
  ["data tachyon refresh", "tachyon"],
  ["data tachyon download de", "tachyon"],
  ["data openfreemap prune --staged --yes", "tileserver"],
  ["services build osrm", "osrm"],
  ["services build-all", "osrm"],
])("protects %s from a concurrent host operation", async (command, target) => {
  const host = await ownedServiceHost({
    withCoordinator: true,
    extraServiceIds: ["osrm", "tachyon", "tileserver"],
  });
  const code = process.exitCode;
  try {
    vi.stubEnv("OPENMAPX_ROOT_DIR", host.root);
    const manifest = join(host.root, "services/osrm/service.json");
    writeFileSync(
      manifest,
      JSON.stringify({
        ...JSON.parse(readFileSync(manifest, "utf8")),
        buildCommand: "openmapx services build osrm",
      }),
    );
    const program = new Command();
    registerDataCommands(program);
    registerServicesCommands(program);
    const invoked: string[][] = [];
    const record = () => {
      invoked.push(heldTargets(host.infraDir));
    };
    vi.spyOn(world, "manageWorld").mockImplementation(async () => {
      record();
      return "ok";
    });
    vi.spyOn(tachyon, "changeTachyon").mockImplementation(async () => record());
    vi.spyOn(builds, "buildServices").mockImplementation(async () => {
      record();
      throw Error("stop after admission");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw Error("exit");
    });
    const run = async () => {
      try {
        await program.parseAsync(command.split(" "), { from: "user" });
      } catch (e) {
        if ((e as Error).message !== "exit") throw e;
      }
    };
    await withHostTargets({ kind: "backup.create", targets: [target] }, run);
    expect(invoked).toEqual([]);
    await run();
    expect(invoked).toEqual([expect.arrayContaining([target])]);
    expect(heldTargets(host.infraDir)).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = code;
    rmSync(host.cleanupRoot, { force: true, recursive: true });
  }
});
