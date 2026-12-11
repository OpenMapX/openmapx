import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { execa } from "execa";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  ensureBuildImages,
  ensureComposeImages,
  ensureHostImages,
  ensureReferencedImages,
  imagePullRunner,
  pullComposeImages,
} from "../src/lib/image-acquisition";

vi.mock("execa", () => ({ execa: vi.fn() }));

const roots: string[] = [];
beforeEach(() => {
  // A Docker configuration without a current context, whatever this machine's is.
  const config = mkdtempSync(join(tmpdir(), "openmapx-cli-docker-config-"));
  roots.push(config);
  vi.stubEnv("DOCKER_CONFIG", config);
  vi.stubEnv("DOCKER_HOST", undefined);
  vi.stubEnv("DOCKER_CONTEXT", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(execa).mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "openmapx-cli-images-"));
  roots.push(root);
  const infraDir = join(root, "infra", "docker");
  // A render prepares the agent's state directory before any anonymous pull.
  mkdirSync(join(infraDir, "state", "ops-agent"), { recursive: true });
  const composePath = join(infraDir, "compose.yml");
  writeFileSync(
    composePath,
    [
      "services:",
      "  api:",
      "    image: official/api:1",
      "    depends_on: [demo]",
      "  demo:",
      "    image: community/demo:1",
      "    depends_on:",
      "      postgis: { condition: service_healthy }",
      "  postgis:",
      "    image: official/postgis:1",
      "",
    ].join("\n"),
  );
  const loaded = [
    { manifest: { id: "api", container: { image: "official/api", tag: "1" } } },
    {
      manifest: { id: "demo", container: { image: "community/demo", tag: "1" } },
      extension: { id: "demo-extension" },
    },
    { manifest: { id: "postgis", container: { image: "official/postgis", tag: "1" } } },
  ] as services.LoadedService[];
  return { paths: { infraDir, composePath }, infraDir, loaded };
}

function recorder(present: (image: string) => boolean = () => false) {
  const calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
  const run: services.PullRunner = async (args, { env }) => {
    calls.push({ args, env });
    return { exitCode: args[1] === "inspect" && !present(String(args.at(-1))) ? 1 : 0, stderr: "" };
  };
  return { calls, run };
}

it("pulls the rendered services and their dependencies, a community one without the shell's credentials", async () => {
  const { paths, infraDir, loaded } = fixture();
  vi.stubEnv("DOCKER_CONFIG", "/operator/credentials");
  vi.stubEnv("DOCKER_AUTH_CONFIG", "inline-credentials");
  const { calls, run } = recorder((image) => image === "official/postgis:1");
  await expect(
    ensureComposeImages(["api"], { withDependencies: true, paths, loaded, run }),
  ).resolves.toEqual({ pulled: ["official/api:1", "community/demo:1"] });
  expect(calls.map(({ args }) => args)).toEqual([
    ["image", "inspect", "official/api:1"],
    ["image", "inspect", "community/demo:1"],
    ["image", "inspect", "official/postgis:1"],
    ["image", "pull", "official/api:1"],
    ["image", "pull", "community/demo:1"],
  ]);
  expect(calls[3]?.env.DOCKER_CONFIG).toBe("/operator/credentials");
  expect(calls[3]?.env.DOCKER_AUTH_CONFIG).toBe("inline-credentials");
  expect(calls[4]?.env.DOCKER_CONFIG).toBe(services.anonymousRegistryDirectory(infraDir));
  expect(calls[4]?.env.DOCKER_AUTH_CONFIG).toBeUndefined();
});

it("names the extension and the rule when a community image cannot be pulled anonymously", async () => {
  const { paths, loaded } = fixture();
  const run: services.PullRunner = async () => ({ exitCode: 1, stderr: "denied" });
  await expect(
    ensureComposeImages(["demo"], { withDependencies: false, paths, loaded, run }),
  ).rejects.toThrow(
    "The image community/demo:1 of demo-extension could not be pulled without credentials. Community images must be publicly pullable.",
  );
});

it("ensures only the selected service without dependencies", async () => {
  const { paths, loaded } = fixture();
  const { calls, run } = recorder(() => true);
  await ensureComposeImages(["api"], { withDependencies: false, paths, loaded, run });
  expect(calls.map(({ args }) => args)).toEqual([["image", "inspect", "official/api:1"]]);
});

it("pulls the selected services again even when present, or every service", async () => {
  const { paths, loaded } = fixture();
  const { calls, run } = recorder(() => true);
  await expect(pullComposeImages(["api"], { paths, loaded, run })).resolves.toEqual([
    "official/api:1",
  ]);
  await expect(pullComposeImages("all", { paths, loaded, run })).resolves.toEqual([
    "official/api:1",
    "community/demo:1",
    "official/postgis:1",
  ]);
  expect(calls.map(({ args }) => args[1])).toEqual(["pull", "pull", "pull", "pull"]);
});

it("refuses a missing image id without trying to pull it", async () => {
  const run = vi.fn<services.PullRunner>(async () => ({ exitCode: 1, stderr: "No such image" }));
  await expect(ensureHostImages([`sha256:${"a".repeat(64)}`], { run })).rejects.toThrow(
    "an image id cannot be pulled",
  );
  expect(run).toHaveBeenCalledTimes(1);
});

it("decides a retained reference's credentials by its registered repository", async () => {
  const { infraDir, loaded } = fixture();
  vi.stubEnv("DOCKER_CONFIG", "/operator/credentials");
  const { calls, run } = recorder();
  await ensureReferencedImages(["official/api:0", "community/demo:0", "retired.example/engine:3"], {
    infraDir,
    loaded,
    run,
    platform: "linux/arm64",
  });
  const pulls = calls.filter(({ args }) => args[1] === "pull");
  expect(pulls.map(({ args }) => args)).toEqual([
    ["image", "pull", "--platform", "linux/arm64", "official/api:0"],
    ["image", "pull", "--platform", "linux/arm64", "community/demo:0"],
    ["image", "pull", "--platform", "linux/arm64", "retired.example/engine:3"],
  ]);
  expect(pulls.map(({ env }) => env.DOCKER_CONFIG)).toEqual([
    "/operator/credentials",
    services.anonymousRegistryDirectory(infraDir),
    services.anonymousRegistryDirectory(infraDir),
  ]);
});

it("runs a data build's image commands through its own runner and reads its failure", async () => {
  const commands: string[][] = [];
  const runner = async (command: string, args: string[], options: { stdio?: string }) => {
    commands.push([command, ...args, String(options.stdio)]);
    if (args[1] !== "inspect" && args[1] !== "pull") return;
    throw Object.assign(new Error("Command failed"), {
      stderr: args[1] === "pull" ? "toomanyrequests: rate limited\nmore" : "No such image",
    });
  };
  await expect(
    ensureBuildImages(["osrm:1"], runner, { cwd: "/srv/omx/infra/docker", infraDir: "/x" }),
  ).rejects.toThrow("The image osrm:1 could not be pulled: toomanyrequests: rate limited");
  expect(commands).toEqual([
    ["docker", "image", "inspect", "osrm:1", "pipe"],
    ["docker", "image", "pull", "osrm:1", "pipe"],
  ]);
});

it("passes exactly the environment it is given to Docker", async () => {
  vi.mocked(execa).mockResolvedValue({ exitCode: 0, stderr: "" } as never);
  await imagePullRunner(["image", "pull", "community/demo:1"], {
    env: { PATH: "/usr/bin", DOCKER_CONFIG: "/anonymous" },
  });
  const [file, args, options] = vi.mocked(execa).mock.calls[0] as unknown as [
    string,
    string[],
    { env: NodeJS.ProcessEnv; extendEnv: boolean },
  ];
  expect([file, args]).toEqual(["docker", ["image", "pull", "community/demo:1"]]);
  expect(options.env).toEqual({ PATH: "/usr/bin", DOCKER_CONFIG: "/anonymous" });
  expect(options.extendEnv).toBe(false);
});

/** Docker answering `context inspect` with `endpoint`, or failing it when null. */
function contextDocker(endpoint: string | null) {
  vi.mocked(execa).mockImplementation((async (_file: string, args: string[]) =>
    args[0] === "context"
      ? endpoint === null
        ? { exitCode: 1, stdout: "", stderr: "context not found" }
        : { exitCode: 0, stdout: `${endpoint}\n`, stderr: "" }
      : { exitCode: 0, stdout: "", stderr: "" }) as never);
}
const contextCalls = () =>
  (vi.mocked(execa).mock.calls as unknown as Array<[string, string[], { env: NodeJS.ProcessEnv }]>)
    .map(([, args, options]) => ({ args, env: options.env }))
    .filter(({ args }) => args[0] === "context");

it.each([
  ["DOCKER_CONTEXT", "colima"],
  ["the configuration's current context", "colima"],
])(
  "pulls a community image anonymously on the endpoint of the context %s selects",
  async (source, context) => {
    const { paths, infraDir, loaded } = fixture();
    const hostConfig = process.env.DOCKER_CONFIG as string;
    if (source === "DOCKER_CONTEXT") vi.stubEnv("DOCKER_CONTEXT", context);
    else
      writeFileSync(join(hostConfig, "config.json"), JSON.stringify({ currentContext: context }));
    contextDocker("unix:///Users/operator/.colima/default/docker.sock");
    const { calls, run } = recorder();
    await ensureComposeImages(["demo"], { withDependencies: false, paths, loaded, run });
    // Resolved once, with the host's configuration, through an indexed template.
    expect(contextCalls()).toEqual([
      {
        args: [
          "context",
          "inspect",
          "--format",
          '{{with index .Endpoints "docker"}}{{.Host}}{{end}}',
          context,
        ],
        env: expect.objectContaining({ DOCKER_CONFIG: hostConfig }),
      },
    ]);
    const pull = calls.find(({ args }) => args[1] === "pull");
    expect(pull?.env.DOCKER_CONFIG).toBe(services.anonymousRegistryDirectory(infraDir));
    expect(pull?.env.DOCKER_HOST).toBe("unix:///Users/operator/.colima/default/docker.sock");
    expect(pull?.env.DOCKER_CONTEXT).toBeUndefined();
    // The inspection before it keeps the host's configuration, which selects the same context.
    expect(calls[0]?.args[1]).toBe("inspect");
    expect(calls[0]?.env.DOCKER_CONFIG).toBe(hostConfig);
    expect(calls[0]?.env.DOCKER_HOST).toBeUndefined();
  },
);

it("refuses an anonymous pull when the active context cannot be resolved", async () => {
  const { paths, loaded } = fixture();
  vi.stubEnv("DOCKER_CONTEXT", "gone");
  contextDocker(null);
  const { calls, run } = recorder();
  await expect(
    ensureComposeImages(["demo"], { withDependencies: false, paths, loaded, run }),
  ).rejects.toThrow(
    "The Docker endpoint of the active context gone could not be resolved, so community images cannot be pulled without credentials on it.",
  );
  expect(calls.map(({ args }) => args[1])).toEqual(["inspect"]);
});

it("refuses an anonymous pull when the active context has no docker endpoint", async () => {
  const { paths, loaded } = fixture();
  vi.stubEnv("DOCKER_CONTEXT", "bare");
  // `with` renders nothing for a missing endpoint, and Docker exits 0.
  contextDocker("");
  const { calls, run } = recorder();
  await expect(
    ensureComposeImages(["demo"], { withDependencies: false, paths, loaded, run }),
  ).rejects.toThrow("The Docker endpoint of the active context bare could not be resolved");
  expect(calls.map(({ args }) => args[1])).toEqual(["inspect"]);
});

it.each([
  [
    "DOCKER_HOST is set",
    { DOCKER_HOST: "tcp://127.0.0.1:2375", DOCKER_CONTEXT: "colima" },
    ["demo"],
  ],
  ["the context is the default", { DOCKER_CONTEXT: "default" }, ["demo"]],
  ["every image is built-in", { DOCKER_CONTEXT: "colima" }, ["postgis"]],
  ["the community image is already present", { DOCKER_CONTEXT: "unresolvable" }, ["demo"]],
])("resolves no context when %s", async (_case, env, ids) => {
  const { paths, loaded } = fixture();
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  contextDocker(null);
  const { run } = recorder(() => true);
  await ensureComposeImages(ids, { withDependencies: false, paths, loaded, run });
  expect(contextCalls()).toEqual([]);
});
