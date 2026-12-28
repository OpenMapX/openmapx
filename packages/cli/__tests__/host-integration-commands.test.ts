import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerIntegrationsCommands } from "../src/commands/integrations";
import {
  installStandaloneIntegration,
  removeStandaloneIntegration,
} from "../src/lib/standalone-integrations";
import { artifact, fixture, record, roots } from "./fixtures/integration-store";

const audit = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/control-audit", () => ({ appendControlAudit: audit }));
let host: ReturnType<typeof fixture>;
vi.mock("../src/lib/extension-host", () => ({
  extensionStores: () => ({ integrations: host.store }),
}));
vi.mock("../src/lib/paths", async (original) => ({
  ...(await original<typeof import("../src/lib/paths")>()),
  repoPaths: () => ({ root: host.root, infraDir: join(host.root, "infra/docker") }),
}));
vi.mock("../src/lib/host-effect", () => ({
  withHostTargets: async (_input: unknown, run: () => Promise<void>) => run(),
}));
beforeEach(() => {
  host = fixture();
  audit.mockReset();
});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
it("installs only the reviewed bytes, cleans up and removes locally by id", async () => {
  const id = "intg-demo";
  const pin = await artifact(host, id);
  const options = { source: pin.path, artifact: true, sha256: pin.sha256 };
  await expect(
    installStandaloneIntegration({ ...options, sha256: "a".repeat(64) }),
  ).rejects.toThrow(/mismatch/);
  expect(record(host, id)).toBeUndefined();
  await installStandaloneIntegration(options);
  expect(record(host, id)).toMatchObject({ extensionId: null });
  expect(
    readdirSync(services.integrationUploadsDirectory(join(host.root, "infra/docker"))),
  ).toEqual([]);
  expect(JSON.stringify(audit.mock.calls)).not.toContain(pin.path);
  await removeStandaloneIntegration(id);
  expect(record(host, id)).toBeUndefined();
  await removeStandaloneIntegration(id);
  expect(audit).toHaveBeenLastCalledWith(expect.anything(), {
    action: "integration.remove",
    integrationId: id,
    phase: "unchanged",
  });
});
it("refuses a built-in or invalid id without publishing", async () => {
  const pin = await artifact(host, "example-routing");
  await expect(
    installStandaloneIntegration({ source: pin.url, artifact: true, sha256: pin.sha256 }),
  ).rejects.toThrow();
  await expect(removeStandaloneIntegration("../invalid")).rejects.toThrow();
  expect(record(host, "example-routing")).toBeUndefined();
});
it("prints why the command refused, without repeating an address that carries a secret", async () => {
  const exitCode = process.exitCode;
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const run = async (...args: string[]) => {
    errors.mockClear();
    process.exitCode = undefined;
    const program = new Command();
    registerIntegrationsCommands(program);
    await program.parseAsync(["integrations", ...args], { from: "user" });
    expect(process.exitCode).toBe(1);
    return errors.mock.calls.flat().join("\n");
  };
  try {
    const builtIn = await artifact(host, "example-routing");
    const install = (source: string, sha256 = builtIn.sha256) =>
      run("install", source, "--artifact", "--sha256", sha256);
    expect(await install(builtIn.url)).toContain("is reserved and cannot be installed");
    expect(await install(builtIn.url, "a".repeat(64))).toContain(
      "The archive does not have the expected SHA-256",
    );
    for (const address of [
      "http://operator:SECRET_SENTINEL@example.test/demo.tar.gz",
      "https://example.test/demo.tar.gz?token=SECRET_SENTINEL",
    ]) {
      const refusal = await install(address);
      expect(refusal).toContain("The archive's address must start with https://");
      expect(refusal).not.toContain("SECRET_SENTINEL");
    }
    // Not recognised as an address, so it is looked up as a path.
    const mistyped = " https://operator:SECRET_SENTINEL@example.test/demo";
    for (const refusal of [await install(mistyped), await run("install", mistyped)]) {
      expect(refusal).toContain("There is no file or directory at this path");
      expect(refusal).not.toContain("SECRET_SENTINEL");
    }
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
    vi.stubEnv("OPENMAPX_ROOT_DIR", host.root);
    vi.stubEnv("INIT_CWD", host.root);
    const outside = await run("install", "/SECRET_SENTINEL");
    expect(outside).toContain("The launcher cannot reach this source");
    expect(outside).not.toContain("SECRET_SENTINEL");
    vi.stubEnv("INIT_CWD", undefined);
    expect(await run("install", "demo")).toContain("Give an absolute path there, or run");
    vi.stubEnv("INIT_CWD", host.root);
    expect(await run("install", ".", "--sha256", "SECRET_SENTINEL")).toContain(
      "supply its SHA-256 with --sha256.",
    );
    vi.spyOn(host.store, "inspect").mockResolvedValueOnce({
      valid: false,
      problems: ["Unknown setting:\n✓ Installed intg-demo\u001b[2J"],
    } as never);
    expect(await install(builtIn.url)).toMatch(
      /^.*install this integration: Unknown setting: ✓ Installed intg-demo\\u001b\[2J.*$/m,
    );
    expect(await run("remove", "../invalid")).toContain("Expected an integration ID.");
  } finally {
    process.exitCode = exitCode;
    vi.unstubAllEnvs();
    errors.mockRestore();
  }
});
