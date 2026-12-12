import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { execa } from "execa";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { pullGenerationImage, startAgentContainer } from "../src/lib/host-release-attempt";

vi.mock("execa", () => ({ execa: vi.fn() }));
// The host lease is host-effect's own; here the effect runs as soon as it is admitted.
vi.mock("../src/lib/host-effect", async (original) => ({
  ...(await original<typeof import("../src/lib/host-effect")>()),
  leasedHostEffect: async (_kind: string, _targets: unknown, effect: () => Promise<number>) =>
    effect(),
}));

const DIGEST = `sha256:${"b".repeat(64)}`;
let root: string;
let other: string;
let infraDir: string;
let present: Set<string>;
const docker: Array<{ args: string[]; config: string | undefined }> = [];

function manifest(id: string, image: string) {
  return { id, name: id, version: "1.0.0", quality: "built-in", container: { image, tag: "1" } };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-host-attempt-images-"));
  infraDir = join(root, "infra", "docker");
  // A render prepares the agent's state directory before any anonymous pull.
  mkdirSync(join(infraDir, "state", "ops-agent"), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  for (const [id, image] of [
    ["ops-agent", "ghcr.io/openmapx/ops-agent"],
    ["api", "ghcr.io/openmapx/api"],
  ] as const) {
    mkdirSync(join(root, "services", id), { recursive: true });
    writeFileSync(join(root, "services", id, "service.json"), JSON.stringify(manifest(id, image)));
  }
  // Another instance is this process's default; the caller's instance must decide.
  other = mkdtempSync(join(tmpdir(), "openmapx-host-attempt-other-"));
  writeFileSync(join(other, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(other, "infra", "docker"), { recursive: true });
  vi.stubEnv("OPENMAPX_ROOT_DIR", other);
  vi.stubEnv("DOCKER_CONFIG", "/operator/docker");
  vi.stubEnv("DOCKER_CONTEXT", undefined);
  present = new Set();
  docker.length = 0;
  vi.mocked(execa)
    .mockReset()
    .mockImplementation((async (
      _file: string,
      args: string[],
      options: { env?: NodeJS.ProcessEnv },
    ) => {
      docker.push({ args: [...args], config: options.env?.DOCKER_CONFIG });
      if (args[0] === "info") return { exitCode: 0, stdout: "linux/x86_64\n", stderr: "" };
      if (args[0] === "image" && args[1] === "inspect")
        return present.has(args.at(-1) as string)
          ? { exitCode: 0, stdout: "[]", stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "No such image" };
      if (args[0] === "image" && args[1] === "pull") {
        present.add(args.at(-1) as string);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }) as never);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

it("pulls a missing generation image for the host's platform with the credentials of its service", async () => {
  const builtIn = `ghcr.io/openmapx/api@${DIGEST}`;
  const retired = `retired.example/engine@${DIGEST}`;
  await pullGenerationImage(builtIn, new AbortController().signal, infraDir);
  await pullGenerationImage(retired, new AbortController().signal, infraDir);
  const pulls = docker.filter(({ args }) => args[1] === "pull");
  expect(pulls.map(({ args }) => args)).toEqual([
    ["image", "pull", "--platform", "linux/amd64", builtIn],
    ["image", "pull", "--platform", "linux/amd64", retired],
  ]);
  // A reference no registered service names never sees the host's credentials.
  expect(pulls.map(({ config }) => config)).toEqual([
    "/operator/docker",
    services.anonymousRegistryDirectory(infraDir),
  ]);
});

it("pulls nothing for a generation image already present", async () => {
  present.add(`ghcr.io/openmapx/api@${DIGEST}`);
  await pullGenerationImage(
    `ghcr.io/openmapx/api@${DIGEST}`,
    new AbortController().signal,
    infraDir,
  );
  expect(docker.some(({ args }) => args[1] === "pull")).toBe(false);
});

it("makes the agent's image present before Compose starts it", async () => {
  await services.commitConfigurationGeneration({
    infraDir,
    services: [
      {
        manifest: manifest("ops-agent", "ghcr.io/openmapx/ops-agent"),
        directory: join(root, "services", "ops-agent"),
        isBuiltIn: true,
        enabled: true,
      } as services.LoadedService,
    ],
    input: {
      domain: "maps.example.test",
      selectedRoots: ["ops-agent"],
      serviceConfigs: [],
      integrationConfigs: [],
      serviceSecrets: [],
    },
    release: null,
  });
  const composeFile = services.configurationGenerationComposeFile(
    infraDir,
    services.currentConfigurationGeneration(infraDir) as string,
  );
  const image = (
    parse(readFileSync(composeFile, "utf8")) as { services: Record<string, { image: string }> }
  ).services["ops-agent"]?.image;
  expect(image).toBe("ghcr.io/openmapx/ops-agent:1");
  await expect(startAgentContainer(infraDir)).resolves.toBe(0);
  const steps = docker.map(({ args }) => (args[0] === "compose" ? args.slice(-4) : args));
  expect(steps).toEqual([
    ["image", "inspect", image],
    ["image", "pull", image],
    ["up", "-d", "--no-deps", "ops-agent"],
  ]);
});
