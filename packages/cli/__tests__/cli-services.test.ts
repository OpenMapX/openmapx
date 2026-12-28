import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services as coreServices } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { writeRecordedRepository } from "../../core/src/services/__tests__/__fixtures__/recorded-repository";
import { registerComposeCommands } from "../src/commands/compose";
import {
  formatServicesTable,
  listServices,
  registerServicesCommands,
} from "../src/commands/services";
import {
  applyServiceSelection,
  disableSelectedServices,
  enableSelectedServices,
  getServiceSelectionSummary,
  readServiceSelection,
  serviceSelectionPath,
} from "../src/lib/service-selection";

// A start's lifecycle needs Docker; here only the guard in front of it runs.
vi.mock("../src/lib/service-lifecycle", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/service-lifecycle")>()),
  runCliServiceLifecycle: vi.fn(async () => undefined),
}));

let tmp: string;

function writeManifest(slug: string, body: Record<string, unknown>) {
  const dir = join(tmp, "services", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "service.json"), JSON.stringify(body), "utf-8");
}

const baseManifest = {
  name: "Test",
  version: "1.0.0",
  quality: "built-in",
  container: { image: "t/x", tag: "latest", expose: [80] },
};

beforeEach(() => {
  delete process.env.OPENMAPX_ENABLED_SERVICES;
  tmp = mkdtempSync(join(tmpdir(), "openmapx-cli-"));
  writeFileSync(join(tmp, "pnpm-workspace.yaml"), "packages: []\n");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

it.each([
  ["services", "start"],
  ["services", "stop"],
  ["services", "restart"],
  ["services", "update"],
  ["compose", "render"],
  ["compose", "up"],
] as const)("%s %s help lists all available presets", (group, action) => {
  const program = new Command();
  registerServicesCommands(program);
  registerComposeCommands(program);
  const parent = program.commands.find((command) => command.name() === group);
  const command = parent?.commands.find((candidate) => candidate.name() === action);
  const help = command?.helpInformation();
  for (const name of Object.keys(coreServices.PRESETS)) expect(help).toContain(name);
});

describe("listServices", () => {
  it("exposes update as the only image-replacement lifecycle name", () => {
    const program = new Command();
    registerServicesCommands(program);
    const services = program.commands.find((command) => command.name() === "services");
    const update = services?.commands.find((command) => command.name() === "update");
    expect(update).toBeDefined();
    expect(update?.aliases()).toEqual([]);
    expect(services?.commands.some((command) => command.name() === "recreate")).toBe(false);
  });

  it("lists installed services", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha", provides: ["routing-engine"] });
    writeManifest("beta", { ...baseManifest, id: "beta", provides: ["geocoder"] });

    const list = await listServices({ rootDir: tmp });
    expect(list.map((s) => s.manifest.id).sort()).toEqual(["alpha", "beta"]);
  });

  it("filters by capability", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha", provides: ["routing-engine"] });
    writeManifest("beta", { ...baseManifest, id: "beta", provides: ["geocoder"] });

    const list = await listServices({ rootDir: tmp, capability: "geocoder" });
    expect(list.map((s) => s.manifest.id)).toEqual(["beta"]);
  });

  it("formats services as table", async () => {
    writeManifest("alpha", { ...baseManifest, id: "alpha", provides: ["routing-engine"] });
    const list = await listServices({ rootDir: tmp });
    const out = formatServicesTable(list);
    expect(out).toContain("alpha");
    expect(out).toContain("routing-engine");
  });

  it("marks only the effective service selection as enabled", async () => {
    writeManifest("api", {
      ...baseManifest,
      id: "api",
      container: {
        ...baseManifest.container,
        dependsOn: [{ service: "postgis", condition: "service_healthy" }],
      },
    });
    writeManifest("postgis", { ...baseManifest, id: "postgis" });
    writeManifest("valhalla", { ...baseManifest, id: "valhalla" });

    const enabled = await listServices({ rootDir: tmp, enabledOnly: true });

    expect(enabled.map((s) => s.manifest.id).sort()).toEqual(["api", "postgis"]);
  });
});

describe("services start", () => {
  async function runCli(args: string[]): Promise<{ code: number; errors: string[] }> {
    const program = new Command();
    program.exitOverride();
    registerServicesCommands(program);
    const errors: string[] = [];
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw Object.assign(Error("exit"), { exitCodeValue: code ?? 0 });
    }) as never);
    const silence = [
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation((message: unknown) => {
        errors.push(String(message));
      }),
    ];
    try {
      await program.parseAsync(["node", "openmapx", ...args]);
      return { code: 0, errors };
    } catch (error) {
      const code = (error as { exitCodeValue?: number }).exitCodeValue;
      if (code === undefined) throw error;
      return { code, errors };
    } finally {
      exit.mockRestore();
      for (const spy of silence) spy.mockRestore();
    }
  }

  it("refuses while a restore-instance run is open, and starts once it completed", async () => {
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const { runCliServiceLifecycle } = await import("../src/lib/service-lifecycle");
    vi.mocked(runCliServiceLifecycle).mockClear();
    const infraDir = join(tmp, "infra", "docker");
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
    coreServices.writeRestoreInstanceState(infraDir, open);
    const refused = await runCli(["services", "start", "valhalla"]);
    expect(refused.code).toBe(1);
    expect(refused.errors.join("\n")).toContain(coreServices.restoreInProgressMessage("b1"));
    expect(runCliServiceLifecycle).not.toHaveBeenCalled();

    coreServices.writeRestoreInstanceState(infraDir, {
      ...open,
      completedAt: "2026-12-02T10:00:00.000Z",
    });
    expect((await runCli(["services", "start", "valhalla"])).code).toBe(0);
    expect(runCliServiceLifecycle).toHaveBeenCalledOnce();
  });
});

describe("service selection persistence", () => {
  it("edits the selection only while holding the configuration writer lock", async () => {
    writeManifest("valhalla", { ...baseManifest, id: "valhalla" });
    const infraDir = join(tmp, "infra", "docker");
    // A render or the agent's apply holds the lock.
    const release = await coreServices.acquireConfigurationOwnership(infraDir);
    const edit = enableSelectedServices(["valhalla"], tmp);
    await new Promise((done) => setTimeout(done, 100));
    expect(readServiceSelection(tmp)).toBeNull();
    release();
    expect((await edit).selected).toContain("valhalla");
    expect(readServiceSelection(tmp)?.selected).toContain("valhalla");
    expect(existsSync(join(infraDir, "state", "host", "configuration", ".writer"))).toBe(false);
  });

  it("enables and disables root selections in the agent's service-selection.json", async () => {
    writeManifest("traefik", { ...baseManifest, id: "traefik" });
    writeManifest("well-known", { ...baseManifest, id: "well-known" });
    writeManifest("api", { ...baseManifest, id: "api" });
    writeManifest("web", { ...baseManifest, id: "web" });
    writeManifest("postgis", { ...baseManifest, id: "postgis" });
    writeManifest("redis", { ...baseManifest, id: "redis" });
    writeManifest("redis-control", { ...baseManifest, id: "redis-control" });
    writeManifest("data-manager", { ...baseManifest, id: "data-manager" });
    writeManifest("valhalla", { ...baseManifest, id: "valhalla" });

    await enableSelectedServices(["valhalla"], tmp);
    expect(readServiceSelection(tmp)?.selected).toContain("valhalla");
    expect((await getServiceSelectionSummary(tmp)).selection.enabledIdsOrdered).toContain(
      "valhalla",
    );

    await disableSelectedServices(["api"], tmp);
    expect(readServiceSelection(tmp)?.selected).not.toContain("api");
    expect((await getServiceSelectionSummary(tmp)).selection.enabledIdsOrdered).not.toContain(
      "api",
    );
  });

  it("saves nothing when an added service is not installed, and names the repair for one saved earlier", async () => {
    writeManifest("motis", { ...baseManifest, id: "motis" });
    writeManifest("valhalla", { ...baseManifest, id: "valhalla" });
    coreServices.writeServiceSelectionFile(join(tmp, "infra/docker"), ["motis"]);
    await expect(enableSelectedServices(["valhalla", "valhala"], tmp)).rejects.toThrow(
      "Not installed: valhala. The selection was not changed.",
    );
    expect(readServiceSelection(tmp)?.selected).toEqual(["motis"]);

    coreServices.writeServiceSelectionFile(join(tmp, "infra/docker"), ["motis", "valhala"]);
    await expect(getServiceSelectionSummary(tmp)).rejects.toThrow(
      "openmapx services disable valhala",
    );
    await disableSelectedServices(["valhala"], tmp);
    expect((await getServiceSelectionSummary(tmp)).selection.enabledIdsOrdered).toEqual(["motis"]);

    // A name that is no service id could change what the command does.
    coreServices.writeServiceSelectionFile(join(tmp, "infra/docker"), ["motis", "--bad\u001b[2J"]);
    await expect(getServiceSelectionSummary(tmp)).rejects.toThrow(
      `Selected service(s) are not installed: --bad\\u001b[2J. Remove them from ${serviceSelectionPath(tmp)}.`,
    );
    await expect(enableSelectedServices(["valhala\u001b[2J"], tmp)).rejects.toThrow(
      "Not installed: valhala\\u001b[2J.",
    );
  });

  it("leaves out a selected service this release cannot run, and still refuses an unknown one", async () => {
    writeManifest("motis", { ...baseManifest, id: "motis" });
    writeRecordedRepository(tmp, {
      extensionId: "old-extension",
      services: [
        {
          id: "old-svc",
          manifest: {
            id: "old-svc",
            name: "Old",
            version: "1.0.0",
            platform: "9.0",
            quality: "community",
            container: { image: "example/old-svc", tag: "1", digest: `sha256:${"a".repeat(64)}` },
          },
        },
      ],
    });
    const registry = new coreServices.ServiceRegistry({ rootDir: tmp });
    await registry.load();
    expect([...registry.retiredServiceIds()]).toEqual(["old-svc"]);
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const applied = applyServiceSelection(registry, {
      rootDir: tmp,
      explicitIds: ["motis", "old-svc"],
    });
    expect(applied.selection.enabledIdsOrdered).toEqual(["motis"]);
    expect(registry.enabled().map((service) => service.manifest.id)).toEqual(["motis"]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Not selected, because this release cannot run them: old-svc"),
    );
    warn.mockRestore();
    expect(() =>
      applyServiceSelection(registry, { rootDir: tmp, explicitIds: ["motis", "unknown"] }),
    ).toThrow("Selected service(s) are not installed: unknown");
    coreServices.writeServiceSelectionFile(join(tmp, "infra/docker"), ["motis", "ops-agent"]);
    expect(() => applyServiceSelection(registry, { rootDir: tmp })).toThrow(
      "Selected service(s) are not installed: ops-agent",
    );
  });

  it("renders from an environment selection before and after the operator removes a retired service", async () => {
    writeManifest("motis", { ...baseManifest, id: "motis" });
    writeRecordedRepository(tmp, {
      extensionId: "old-extension",
      services: [
        {
          id: "old-svc",
          manifest: {
            id: "old-svc",
            name: "Old",
            version: "1.0.0",
            platform: "9.0",
            quality: "community",
            container: { image: "example/old-svc", tag: "1", digest: `sha256:${"a".repeat(64)}` },
          },
        },
      ],
    });
    const registry = new coreServices.ServiceRegistry({ rootDir: tmp });
    await registry.load();
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => {
      warn.mockRestore();
      vi.unstubAllEnvs();
    });
    vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "motis,old-svc");
    expect(applyServiceSelection(registry, { rootDir: tmp })).toMatchObject({
      source: "env",
      requestedIds: ["motis"],
    });
    vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "motis");
    expect(applyServiceSelection(registry, { rootDir: tmp })).toMatchObject({
      source: "env",
      requestedIds: ["motis"],
    });
  });
});
