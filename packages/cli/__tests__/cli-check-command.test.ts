import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerCheckCommand } from "../src/commands/check";
import { dockerCompose } from "../src/lib/docker";
import { selectedReleaseServiceFiles } from "../src/lib/release-service-files";

// The check stops at its first Docker call unless a test answers it; what it
// reported before that is what the override test reads.
vi.mock("../src/lib/docker", () => ({
  dockerCompose: vi.fn(async () => ({ exitCode: 1, stdout: "", stderr: "no Docker in this test" })),
  dockerRun: vi.fn(),
}));
vi.mock("execa", () => ({ execa: vi.fn(async () => ({ exitCode: 1, stdout: "", stderr: "" })) }));
// No release is selected unless a test selects one.
vi.mock("../src/lib/release-service-files", () => ({
  selectedReleaseServiceFiles: vi.fn(async () => "none"),
}));

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-check-command-"));
  writeFileSync(join(tmp, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(tmp, "services"), { recursive: true });
  mkdirSync(join(tmp, "infra", "docker"), { recursive: true });
  vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
  vi.stubEnv("POSTGRES_PASSWORD", "x".repeat(24));
  vi.stubEnv("POSTGRES_USER", "postgres");
  vi.stubEnv("BETTER_AUTH_SECRET", "a".repeat(32));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit:${code}`);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

it("reports the overrides in use without comparing the checkout to the release", async () => {
  const directory = join(tmp, "services", "martin");
  mkdirSync(join(directory, "config"), { recursive: true });
  const manifest = {
    id: "martin",
    name: "martin",
    version: "1.0.0",
    quality: "built-in",
    container: { image: "example/martin", tag: "1" },
    bindMounts: [{ source: "config/martin.yaml", target: "/etc/martin/martin.yaml" }],
  };
  writeFileSync(join(directory, "service.json"), JSON.stringify(manifest));
  writeFileSync(join(directory, "config", "martin.yaml"), "listen_addresses: 0.0.0.0:3000\n");
  const override = join(tmp, "infra", "docker", "overrides", "services", "martin", "config");
  mkdirSync(override, { recursive: true, mode: 0o755 });
  writeFileSync(join(override, "martin.yaml"), "users: ['op:$2y$05$secret-hash']\n");
  // Whatever the umask: overrides group or others may write are refused.
  chmodSync(join(override, "martin.yaml"), 0o644);
  const checkout = services.releaseServiceFiles([
    { manifest, directory, isBuiltIn: true, enabled: true } as services.LoadedService,
  ]);
  vi.mocked(selectedReleaseServiceFiles).mockResolvedValue({
    files: { ...checkout, origin: "release", manifests: new Map([["martin", "0".repeat(64)]]) },
    release: "r1",
    image: "ghcr.io/openmapx/cli@sha256:1",
    revision: "a".repeat(40),
  });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  // log.info: stdout, which Run diagnostics shows as information.
  const infos = vi.spyOn(console, "log").mockImplementation(() => {});
  const check = async () => {
    const program = new Command();
    registerCheckCommand(program);
    await expect(program.parseAsync(["check"], { from: "user" })).rejects.toThrow("exit:1");
  };
  const lines = () => errors.mock.calls.flat().map(String);
  try {
    // A checkout file and manifest that differ from the release's are not compared.
    writeFileSync(join(directory, "config", "martin.yaml"), "listen_addresses: 0.0.0.0:3001\n");
    await check();
    // How things are, with nothing to do: information, on stdout, without ⚠.
    const information = infos.mock.calls.flat().map(String);
    expect(information).toContainEqual(
      "Service file overrides in use, in place of the release's files (infra/docker/overrides/services): martin/config/martin.yaml.",
    );
    expect(lines().join("\n")).not.toContain("Service file overrides in use");
    expect(lines().join("\n")).not.toContain("services/martin");
    expect(lines().join("\n")).not.toContain("host render refuses");
    expect([...lines(), ...information].join("\n")).not.toContain("secret-hash");
  } finally {
    vi.mocked(selectedReleaseServiceFiles).mockResolvedValue("none");
  }
});

it.each([
  ["the whole stack is down", "", "Not running: postgis, web."],
  [
    "one service exited",
    '{"Service":"postgis","State":"running","Health":"healthy"}\n{"Service":"web","State":"exited","ExitCode":1}\n',
    "Not running: web.",
  ],
])("names what does not run and exits 1 when %s", async (_case, listed, expected) => {
  const all = vi.fn();
  vi.mocked(dockerCompose).mockImplementation(async (args) => {
    if (args[0] === "ps") all(args.includes("--all"));
    const config = { services: { postgis: {}, web: { restart: "unless-stopped" } } };
    return { exitCode: 0, stdout: args[0] === "ps" ? listed : JSON.stringify(config), stderr: "" };
  });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const program = new Command();
  registerCheckCommand(program);
  await expect(program.parseAsync(["check", "--no-probe"], { from: "user" })).rejects.toThrow(
    "exit:1",
  );
  expect(all).toHaveBeenCalledWith(true);
  expect(errors.mock.calls.flat().join("\n")).toContain(expected);
});
