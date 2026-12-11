import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services as coreServices } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { leasedHostEffect, infra } = vi.hoisted(() => ({
  leasedHostEffect: vi.fn(async () => 0),
  infra: { dir: "" },
}));
vi.mock("../lib/host-effect", async (importActual) => ({
  ...(await importActual<typeof import("../lib/host-effect")>()),
  leasedHostEffect,
}));
vi.mock("../lib/paths", async (importActual) => ({
  ...(await importActual<typeof import("../lib/paths")>()),
  repoPaths: () => ({ infraDir: infra.dir }),
}));

const { registerServicesCommands } = await import("./services");

class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

const run = async (...args: string[]): Promise<number> => {
  const program = new Command().exitOverride();
  registerServicesCommands(program);
  try {
    await program.parseAsync(["services", ...args], { from: "user" });
  } catch (error) {
    if (error instanceof Exit) return error.code;
    throw error;
  }
  return 0;
};

const open = {
  version: 1 as const,
  runId: "r1",
  backup: "b1",
  manifestSha256: "a".repeat(64),
  cliRelease: null,
  startedAt: "2026-12-02T09:00:00.000Z",
  steps: {},
  wrote: [],
  lease: null,
  completedAt: null,
};

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-cli-services-restart-"));
  infra.dir = join(root, "infra", "docker");
  mkdirSync(join(infra.dir, "state"), { recursive: true });
  leasedHostEffect.mockClear();
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Exit(Number(code ?? 0));
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe("openmapx services restart", () => {
  it("refuses while a restore-instance run is open and restarts once it completed", async () => {
    coreServices.writeRestoreInstanceState(infra.dir, open);
    expect(await run("restart", "photon")).toBe(1);
    expect(leasedHostEffect).not.toHaveBeenCalled();
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain(
      coreServices.restoreInProgressMessage("b1"),
    );

    coreServices.writeRestoreInstanceState(infra.dir, {
      ...open,
      completedAt: "2026-12-02T10:00:00.000Z",
    });
    expect(await run("restart", "photon")).toBe(0);
    expect(leasedHostEffect).toHaveBeenCalledWith(
      "services.restart",
      ["photon"],
      expect.any(Function),
    );
  });
});
