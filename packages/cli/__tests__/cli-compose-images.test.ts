import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootLeaseAdmission } from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerComposeCommands, renderComposeForRepo } from "../src/commands/compose";
import { dockerComposeStream, engineDocker, pulledImageIds } from "../src/lib/docker";
import { withHostTargets } from "../src/lib/host-effect";
import { ensureComposeImages, pullComposeImages } from "../src/lib/image-acquisition";

// These tests refuse held targets; none waits for a holder to finish.
rootLeaseAdmission.waitMs = 250;

vi.setConfig({ testTimeout: 60000 });

const order: string[] = [];
// Named Docker and registry edges; the commands, the renderer and the files are real.
vi.mock("../src/lib/docker", async (original) => ({
  ...(await original<typeof import("../src/lib/docker")>()),
  dockerComposeStream: vi.fn(async (args: string[]) => {
    order.push(`compose ${args.join(" ")}`);
    return 0;
  }),
  engineDocker: vi.fn(),
  localImageIds: vi.fn(async () => ({})),
  pulledImageIds: vi.fn(async () => ({})),
}));
vi.mock("../src/lib/hardlinks", async (original) => ({
  ...(await original<typeof import("../src/lib/hardlinks")>()),
  applyGeneratedHardlinksBeforeStart: vi.fn(async () => undefined),
}));
vi.mock("../src/lib/image-acquisition", async (original) => ({
  ...(await original<typeof import("../src/lib/image-acquisition")>()),
  ensureComposeImages: vi.fn(),
  pullComposeImages: vi.fn(),
}));

let root: string;
beforeEach(() => {
  order.length = 0;
  root = mkdtempSync(join(tmpdir(), "openmapx-compose-images-"));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(root, "infra/docker"), { recursive: true });
  for (const id of ["alpha", "beta"]) {
    mkdirSync(join(root, "services", id), { recursive: true });
    writeFileSync(
      join(root, "services", id, "service.json"),
      JSON.stringify({
        id,
        name: id,
        version: "1.0.0",
        quality: "built-in",
        container: { image: `fixture/${id}`, tag: "1" },
      }),
    );
  }
  for (const [key, value] of Object.entries({
    OPENMAPX_ROOT_DIR: root,
    OPENMAPX_RELEASE: "local",
    DOMAIN: "example.test",
    OPENMAPX_ENABLED_SERVICES: "",
    POSTGRES_PASSWORD: "p".repeat(24),
    BETTER_AUTH_SECRET: "a".repeat(32),
  }))
    vi.stubEnv(key, value);
  services.writeServiceSelectionFile(join(root, "infra/docker"), ["alpha", "beta"]);
  vi.mocked(dockerComposeStream).mockClear();
  vi.mocked(ensureComposeImages)
    .mockReset()
    .mockImplementation(async (ids) => {
      order.push(`ensure ${ids.join(" ")}`);
      return { pulled: [] };
    });
  vi.mocked(pullComposeImages).mockReset().mockResolvedValue(["fixture/alpha:1"]);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit:${code}`);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function compose(...args: string[]) {
  const program = new Command();
  registerComposeCommands(program);
  return program.parseAsync(["compose", ...args], { from: "user" });
}

it("compose up makes every enabled image and its dependencies' present before Compose starts them", async () => {
  await expect(compose("up")).rejects.toThrow("exit:0");
  expect(vi.mocked(ensureComposeImages).mock.calls).toEqual([
    [["alpha", "beta"], { withDependencies: true }],
  ]);
  expect(order).toEqual(["ensure alpha beta", "compose up -d alpha beta"]);
});

it("compose up starts nothing while another operation holds one of the containers", async () => {
  await withHostTargets({ kind: "services.restart", targets: ["beta"] }, async () => {
    await expect(compose("up")).rejects.toThrow("exit:1");
  });
  expect(dockerComposeStream).not.toHaveBeenCalled();
  expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain("services.restart");
});

it("compose up keeps the containers held when it was killed", async () => {
  vi.mocked(dockerComposeStream).mockResolvedValueOnce(143);
  await expect(compose("up")).rejects.toThrow("exit:143");
  await expect(compose("up")).rejects.toThrow("exit:1");
  expect(dockerComposeStream).toHaveBeenCalledOnce();
});

it("compose up retains the compatible engine and refuses an undecidable transition", async () => {
  const infraDir = join(root, "infra/docker");
  const database = (tag: string) =>
    writeFileSync(
      join(root, "services/alpha/service.json"),
      JSON.stringify({
        id: "alpha",
        name: "alpha",
        version: "1.0.0",
        quality: "built-in",
        container: { image: "fixture/alpha", tag },
        volumes: [{ name: "openmapx-pgdata", mountAt: "/var/lib/postgresql" }],
      }),
    );
  database("18");
  await expect(compose("up")).rejects.toThrow("exit:0");
  database("19");
  let acquired = false;
  vi.mocked(pulledImageIds).mockImplementation(async (refs) => {
    if (refs.alpha === "fixture/alpha:19") acquired = true;
    return {};
  });
  vi.mocked(engineDocker).mockImplementation(async (args) => {
    if (args[0] === "volume") return "openmapx_openmapx-pgdata";
    if (args[0] === "run") return "18";
    if (args[0] === "ps") return "";
    if (!acquired) throw Error("missing image");
    return JSON.stringify([args.at(-1) === "fixture/alpha:19" ? "PG_MAJOR=19" : "PG_MAJOR=18"]);
  });
  await expect(compose("up")).rejects.toThrow("exit:0");
  const revision = services.currentConfigurationGeneration(infraDir) as string;
  expect(services.readEngineHolds(infraDir)).toEqual([
    { serviceId: "alpha", imageMajor: 19, foundMajors: [18], heldImage: "fixture/alpha:18" },
  ]);
  expect(services.readGenerationServiceVolumes(infraDir, revision).alpha?.image).toBe(
    "fixture/alpha:18",
  );
  vi.mocked(engineDocker).mockRejectedValue(Error("inspect failed"));
  vi.mocked(dockerComposeStream).mockClear();
  await expect(compose("up")).rejects.toThrow("exit:1");
  expect(services.currentConfigurationGeneration(infraDir)).toBe(revision);
  expect(dockerComposeStream).not.toHaveBeenCalled();
});

it("compose up starts nothing and exits 1 when an image cannot be pulled", async () => {
  vi.mocked(ensureComposeImages).mockRejectedValue(
    new services.ImagePullError(
      "fixture/beta:1",
      "host",
      "The image fixture/beta:1 could not be pulled",
    ),
  );
  await expect(compose("up")).rejects.toThrow("exit:1");
  expect(dockerComposeStream).not.toHaveBeenCalled();
  expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain(
    "The image fixture/beta:1 could not be pulled",
  );
});

it.each([
  [[], "all"],
  [["alpha"], ["alpha"]],
] as const)("compose pull %j pulls %j through the one pull function", async (ids, expected) => {
  await expect(compose("pull", ...ids)).rejects.toThrow("exit:0");
  expect(vi.mocked(pullComposeImages).mock.calls).toEqual([[expected, {}]]);
  expect(dockerComposeStream).not.toHaveBeenCalled();
});

it("compose pull exits 1 when an image cannot be pulled", async () => {
  vi.mocked(pullComposeImages).mockRejectedValue(
    new services.ImagePullError(
      "fixture/alpha:1",
      "host",
      "The image fixture/alpha:1 could not be pulled",
    ),
  );
  await expect(compose("pull", "alpha")).rejects.toThrow("exit:1");
});

it("acquires a missing non-database image before the service start render inspects it", async () => {
  const infraDir = join(root, "infra/docker");
  await renderComposeForRepo({ services: ["beta"] });
  writeFileSync(
    join(root, "services/alpha/service.json"),
    JSON.stringify({
      id: "alpha",
      name: "alpha",
      version: "1.0.0",
      quality: "built-in",
      container: { image: "fixture/alpha", tag: "1" },
      volumes: [{ name: "openmapx-data", mountAt: "/data" }],
    }),
  );
  let present = false;
  vi.mocked(pulledImageIds).mockImplementation(async (refs) => {
    present = refs.alpha === "fixture/alpha:1";
    return {};
  });
  vi.mocked(engineDocker).mockImplementation(async (args) => {
    if (args[0] === "volume") return "openmapx_openmapx-data";
    if (args[0] === "image" && present) return "[]";
    throw Error("missing image or unexpected probe");
  });
  const result = await renderComposeForRepo({ services: ["alpha", "beta"] });
  expect(services.currentConfigurationGeneration(infraDir)).toBe(result.revisionId);
  expect(result.enabledServiceIds).toContain("alpha");
  expect(present).toBe(true);
});
