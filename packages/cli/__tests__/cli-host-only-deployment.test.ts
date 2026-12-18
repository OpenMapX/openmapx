import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerComposeCommands } from "../src/commands/compose";
import { registerServicesCommands } from "../src/commands/services";
import { dockerComposeStream } from "../src/lib/docker";
import { ensureComposeImages, pullComposeImages } from "../src/lib/image-acquisition";
import { releaseForStart } from "../src/lib/release";
import { buildServices } from "../src/lib/service-builds";
import { runCliServiceLifecycle } from "../src/lib/service-lifecycle";
import {
  disableSelectedServices,
  enableSelectedServices,
  getServiceSelectionSummary,
} from "../src/lib/service-selection";

// No Docker, registry, lease store or selection file: every effect these
// commands could reach is a spy, and any process Docker call fails the test.
vi.mock("execa", () => ({
  execa: vi.fn(() => {
    throw Error("Docker was called");
  }),
}));
vi.mock("../src/lib/service-selection", async (original) => ({
  ...(await original<typeof import("../src/lib/service-selection")>()),
  enableSelectedServices: vi.fn(async () => ({ selected: ["photon"] })),
  disableSelectedServices: vi.fn(async () => ({ selected: [] })),
  getServiceSelectionSummary: vi.fn(async () => ({
    source: "file",
    requestedIds: ["photon"],
    selection: { enabledIdsOrdered: ["photon"], warnings: [] },
  })),
}));
vi.mock("../src/lib/service-lifecycle", async (original) => ({
  ...(await original<typeof import("../src/lib/service-lifecycle")>()),
  runCliServiceLifecycle: vi.fn(async () => {}),
}));
vi.mock("../src/lib/service-builds", async (original) => ({
  ...(await original<typeof import("../src/lib/service-builds")>()),
  buildServices: vi.fn(async () => ({ completedIds: [], failures: [] })),
}));
vi.mock("../src/lib/image-acquisition", async (original) => ({
  ...(await original<typeof import("../src/lib/image-acquisition")>()),
  pullComposeImages: vi.fn(async () => []),
  ensureComposeImages: vi.fn(async () => undefined),
}));
vi.mock("../src/lib/release", async (original) => ({
  ...(await original<typeof import("../src/lib/release")>()),
  releaseForStart: vi.fn(async () => ({ manifest: null, resolved: false })),
  touchesReleasePinnedServices: vi.fn(() => false),
}));
vi.mock("../src/lib/docker", async (original) => ({
  ...(await original<typeof import("../src/lib/docker")>()),
  dockerComposeStream: vi.fn(async () => 0),
}));

let root: string;
let infraDir: string;
let printed: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-host-only-deployment-"));
  infraDir = join(root, "infra/docker");
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(infraDir, { recursive: true });
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  vi.stubEnv("OPENMAPX_RELEASE", "local");
  printed = [];
  for (const stream of ["log", "error", "warn", "info"] as const)
    vi.spyOn(console, stream).mockImplementation((line: string) => {
      printed.push(String(line));
    });
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw Error(`exit:${code ?? 0}`);
  });
  for (const spy of [
    enableSelectedServices,
    disableSelectedServices,
    getServiceSelectionSummary,
    runCliServiceLifecycle,
    buildServices,
    pullComposeImages,
    ensureComposeImages,
    releaseForStart,
    dockerComposeStream,
    execa,
  ])
    vi.mocked(spy).mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function run(args: string[]): Promise<{ error: string | null }> {
  const program = new Command().exitOverride();
  registerServicesCommands(program);
  registerComposeCommands(program);
  return program.parseAsync(["node", "openmapx", ...args]).then(
    () => ({ error: null }),
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
  );
}

function expectNoDeploymentEffect(): void {
  expect(enableSelectedServices).not.toHaveBeenCalled();
  expect(disableSelectedServices).not.toHaveBeenCalled();
  expect(getServiceSelectionSummary).not.toHaveBeenCalled();
  expect(runCliServiceLifecycle).not.toHaveBeenCalled();
  expect(pullComposeImages).not.toHaveBeenCalled();
  expect(ensureComposeImages).not.toHaveBeenCalled();
  expect(releaseForStart).not.toHaveBeenCalled();
  expect(dockerComposeStream).not.toHaveBeenCalled();
  expect(execa).not.toHaveBeenCalled();
  // No selection file, generation, lease or lock was written.
  expect(readdirSync(infraDir)).toEqual([]);
}

describe("service deployment commands on the host", () => {
  it("enables and disables the selection", async () => {
    await run(["services", "enable", "photon"]);
    expect(enableSelectedServices).toHaveBeenCalledWith(["photon"]);
    await run(["services", "disable", "photon"]);
    expect(disableSelectedServices).toHaveBeenCalledWith(["photon"]);
  });

  it("updates services", async () => {
    const result = await run(["services", "update", "martin", "--no-deps"]);
    expect(result.error).toBe("exit:0");
    expect(runCliServiceLifecycle).toHaveBeenCalledWith({
      action: "update",
      serviceIds: ["martin"],
      noDeps: true,
      expectedConfigurationRevisionId: undefined,
    });
  });

  it("pulls images", async () => {
    const result = await run(["compose", "pull", "martin"]);
    expect(result.error).toBe("exit:0");
    expect(pullComposeImages).toHaveBeenCalledWith(["martin"], {});
  });

  it("allows rendering a host selection", async () => {
    const result = await run(["compose", "render", "--services", "photon"]);
    expect(result.error).toBe("exit:1");
    expect(printed.join("\n")).toContain("Render failed:");
  });

  it("starts the stack through the render", async () => {
    // The render refuses the fixture's missing .env after release resolution.
    const result = await run(["compose", "up"]);
    expect(result.error).toBe("exit:1");
    expect(releaseForStart).toHaveBeenCalledOnce();
    expect(printed.join("\n")).toContain("Render failed:");
  });
});
