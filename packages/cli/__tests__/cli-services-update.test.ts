import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { renderComposeForRepo, renderComposeWithWriter } from "../src/commands/compose";
import { registerServicesCommands } from "../src/commands/services";
import { migrateBeforeApiUpdate } from "../src/lib/api-migrations";
import { dockerComposeStream } from "../src/lib/docker";

vi.setConfig({ testTimeout: 60000 });

// Named external Docker/registry edges. Commands, files, renderer, locks and receipts are real.
vi.mock("../src/commands/compose", async (original) => {
  const actual = await original<typeof import("../src/commands/compose")>();
  return { ...actual, renderComposeWithWriter: vi.fn(actual.renderComposeWithWriter) };
});
vi.mock("../src/lib/docker", async (original) => {
  const actual = await original<typeof import("../src/lib/docker")>();
  return {
    ...actual,
    dockerComposeStream: vi.fn(),
    // Native Compose's JSON inspection edge, over the actual generated model.
    dockerCompose: vi.fn(async (args: string[], rootDir?: string) => {
      if (args.join(" ") !== "config --format json") return actual.dockerCompose(args, rootDir);
      const yaml = readFileSync(
        join(root, "infra/docker", services.CURRENT_CONFIGURATION, "docker-compose.generated.yml"),
        "utf8",
      );
      return { exitCode: 0, stderr: "", stdout: JSON.stringify(parseYaml(yaml)) };
    }),
  };
});

// The migration step's own Docker calls are api-migrations.test.ts's.
vi.mock("../src/lib/api-migrations", () => ({
  API_SERVICE_ID: "api",
  migrateBeforeApiUpdate: vi.fn(async () => 0),
}));
// The registry edge: the explicit pull and the presence of every started image.
const images = vi.hoisted(() => ({
  pull: vi.fn<(ids: readonly string[] | "all") => Promise<string[]>>(),
  ensure:
    vi.fn<(ids: readonly string[], options: { withDependencies: boolean }) => Promise<unknown>>(),
}));
vi.mock("../src/lib/image-acquisition", async (original) => ({
  ...(await original<typeof import("../src/lib/image-acquisition")>()),
  pullComposeImages: images.pull,
  ensureComposeImages: images.ensure,
}));
const pulls = () => images.pull.mock.calls.map(([ids]) => ids);
const pullRefused = (image: string) =>
  new services.ImagePullError(image, "host", `The image ${image} could not be pulled`);

let root: string, seed: string;
beforeEach(async () => {
  vi.mocked(renderComposeWithWriter).mockReset();
  root = mkdtempSync(join(tmpdir(), "omx-cli-update-"));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(root, "infra/docker"), { recursive: true });
  const ids = ["transitous-runner", "data-manager", "web", "api", "valhalla"];
  for (const id of ids) {
    const directory = join(root, "services", id);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, "service.json"),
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
  services.writeServiceSelectionFile(join(root, "infra/docker"), ids);
  seed = (await renderComposeForRepo({ rootDir: root, domain: "example.test" })).revisionId;
  vi.mocked(dockerComposeStream).mockReset().mockResolvedValue(0);
  vi.mocked(migrateBeforeApiUpdate).mockReset().mockResolvedValue(0);
  images.pull.mockReset().mockResolvedValue([]);
  images.ensure.mockReset().mockResolvedValue({ pulled: [] });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit:${code}`);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function update(...ids: string[]) {
  const program = new Command();
  registerServicesCommands(program);
  return program.parseAsync(["services", "update", ...ids], { from: "user" });
}

/** Makes `web` depend on `transitous-runner` started and, if asked, `api` healthy. */
function webDependsOnRunner(healthyApi = false) {
  writeFileSync(
    join(root, "services/web/service.json"),
    JSON.stringify({
      id: "web",
      name: "web",
      version: "1.0.0",
      quality: "built-in",
      container: {
        image: "fixture/web",
        tag: "1",
        dependsOn: [
          { service: "transitous-runner", condition: "service_started" },
          ...(healthyApi ? [{ service: "api", condition: "service_healthy" }] : []),
        ],
      },
    }),
  );
}

describe("services update pull failures", () => {
  it("stops before recreation when a release cannot be pulled", async () => {
    images.pull.mockRejectedValueOnce(pullRefused("fixture/api:1"));
    await expect(update("api", "transitous-runner")).rejects.toThrow("exit:1");
    expect(pulls()).toEqual([["api", "transitous-runner"]]);
    expect(images.ensure).not.toHaveBeenCalled();
    expect(dockerComposeStream).not.toHaveBeenCalled();
  });

  it("recreates a pinned release after a successful pull", async () => {
    await expect(update("api")).rejects.toThrow("exit:0");
    expect(pulls()).toEqual([["api"]]);
    expect(images.ensure.mock.calls.map(([ids, options]) => [ids, options])).toEqual([
      [["api"], expect.objectContaining({ withDependencies: false })],
    ]);
    expect(vi.mocked(dockerComposeStream).mock.calls).toEqual([
      [["up", "-d", "--force-recreate", "--no-deps", "api"]],
    ]);
  });

  it("recreates nothing when an image the recreation needs cannot be pulled", async () => {
    webDependsOnRunner();
    images.ensure.mockRejectedValueOnce(pullRefused("fixture/transitous-runner:1"));
    await expect(update("web")).rejects.toThrow("exit:1");
    expect(
      images.ensure.mock.calls.map(([ids, options]) => [ids, options.withDependencies]),
    ).toEqual([[["transitous-runner"], true]]);
    expect(dockerComposeStream).not.toHaveBeenCalled();
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain(
      "The image fixture/transitous-runner:1 could not be pulled",
    );
  });

  it("starts only the dependencies before replacing the named service alone", async () => {
    webDependsOnRunner();
    await expect(update("web")).rejects.toThrow("exit:0");
    // A dependency needed only started is not waited for, as Compose would not.
    expect(pulls()).toEqual([["web"]]);
    expect(vi.mocked(dockerComposeStream).mock.calls).toEqual([
      [["up", "-d", "--no-recreate", "transitous-runner"]],
      [["up", "-d", "--force-recreate", "--no-deps", "web"]],
    ]);
  });

  it("waits, within a bound, only for the dependencies needed healthy", async () => {
    webDependsOnRunner(true);
    await expect(update("web")).rejects.toThrow("exit:0");
    const calls = vi.mocked(dockerComposeStream).mock.calls.map((call) => call[0]);
    expect(pulls()).toEqual([["web"]]);
    expect(calls).toEqual([
      [
        "up",
        "-d",
        "--wait",
        "--wait-timeout",
        expect.stringMatching(/^\d+$/),
        "--no-recreate",
        "api",
      ],
      ["up", "-d", "--no-recreate", "transitous-runner"],
      ["up", "-d", "--force-recreate", "--no-deps", "web"],
    ]);
    // Half of what remains of the update's fifteen-minute budget.
    const seconds = Number(calls[0]?.[4]);
    expect(seconds).toBeGreaterThan(400);
    expect(seconds).toBeLessThanOrEqual(450);
  });

  it("replaces nothing when the dependencies needed healthy fail to become healthy", async () => {
    webDependsOnRunner(true);
    vi.mocked(dockerComposeStream).mockResolvedValueOnce(1);
    await expect(update("web")).rejects.toThrow("exit:1");
    expect(vi.mocked(dockerComposeStream).mock.calls).toHaveLength(1);
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toMatch(
      /The dependencies api did not start or become healthy within \d+ seconds; nothing was replaced/,
    );
  });

  it("replaces nothing when starting the dependencies fails", async () => {
    webDependsOnRunner();
    vi.mocked(dockerComposeStream).mockResolvedValueOnce(5);
    await expect(update("web")).rejects.toThrow("exit:5");
    expect(pulls()).toEqual([["web"]]);
    expect(vi.mocked(dockerComposeStream).mock.calls).toEqual([
      [["up", "-d", "--no-recreate", "transitous-runner"]],
    ]);
  });

  it("passes --no-deps only to ordinary target recreation", async () => {
    await expect(update("--no-deps", "web", "transitous-runner", "api")).rejects.toThrow("exit:0");
    expect(pulls()).toEqual([["api", "transitous-runner", "web"]]);
    expect(vi.mocked(dockerComposeStream).mock.calls).toEqual([
      [["up", "-d", "--force-recreate", "--no-deps", "api", "transitous-runner", "web"]],
    ]);
  });

  it("refuses an explicitly unpinned local image after a failed pull", async () => {
    images.pull.mockRejectedValueOnce(pullRefused("fixture/api:1"));
    await expect(update("api")).rejects.toThrow("exit:1");
    expect(pulls()).toEqual([["api"]]);
    expect(dockerComposeStream).not.toHaveBeenCalled();
  });

  it("does not pull or recreate release images the applied configuration does not pin", async () => {
    vi.stubEnv("OPENMAPX_RELEASE", "main");
    await expect(update("api")).rejects.toThrow("exit:1");
    expect(images.pull).not.toHaveBeenCalled();
    expect(dockerComposeStream).not.toHaveBeenCalled();
  });

  it("refuses recreation of a locally built service after a failed pull", async () => {
    images.pull.mockRejectedValueOnce(pullRefused("fixture/valhalla:1"));
    await expect(update("valhalla")).rejects.toThrow("exit:1");
    expect(pulls()).toEqual([["valhalla"]]);
    expect(dockerComposeStream).not.toHaveBeenCalled();
  });
  it("pulls before full generation preparation, hardlinks and recreation", async () => {
    const events: string[] = [];
    images.pull.mockImplementation(async () => {
      expect(services.currentConfigurationGeneration(join(root, "infra/docker"))).toBe(seed);
      events.push("pull");
      return [];
    });
    vi.mocked(dockerComposeStream).mockImplementation(async () => {
      const current = services.currentConfigurationGeneration(join(root, "infra/docker"));
      expect(current).not.toBe(seed);
      const directory = join(root, "infra/docker/state/host/lifecycle");
      const [envelopeName] = readdirSync(directory);
      assert.isDefined(envelopeName);
      const raw = JSON.parse(readFileSync(join(directory, envelopeName), "utf8"));
      const receipt = await services.readServiceLifecycleReceipt({
        dataRoot: join(root, "infra/docker/data"),
        execution: raw.current.receipt.execution,
      });
      expect(receipt).toMatchObject({
        phase: "hardlinks_applied",
        finalRevisionId: current,
        hardlinks: { applied: true, entries: 0 },
      });
      events.push("recreate");
      return 0;
    });
    await expect(update("api")).rejects.toThrow("exit:0");
    expect(events).toEqual(["pull", "recreate"]);
  });
});

describe("services update rendering", () => {
  it("does not recreate when rendering after the pull cannot resolve the deployment user", async () => {
    vi.mocked(renderComposeWithWriter).mockRejectedValueOnce(
      new Error(
        "The instance directory /srv/openmapx is owned by root, so the deployment's user cannot be taken from it: set UID and GID in /srv/openmapx/infra/docker/.env to the account that runs the stack",
      ),
    );
    await expect(update("api")).rejects.toThrow("exit:1");
    expect(pulls()).toEqual([["api"]]);
    expect(dockerComposeStream).not.toHaveBeenCalled();
    expect(renderComposeWithWriter).toHaveBeenCalled();
  });
});

describe("services update and the API's database migrations", () => {
  it("migrates after the pull and before recreation when the API is replaced", async () => {
    const order: string[] = [];
    vi.mocked(dockerComposeStream).mockImplementation(async (args) => {
      const [command] = args;
      assert.isDefined(command, "docker compose was called without a command");
      order.push(command);
      return 0;
    });
    vi.mocked(migrateBeforeApiUpdate).mockImplementation(async () => {
      order.push("migrate");
      return 0;
    });
    images.pull.mockImplementation(async () => {
      order.push("pull");
      return [];
    });
    images.ensure.mockImplementation(async () => {
      order.push("ensure");
      return { pulled: [] };
    });
    await expect(update("--no-deps", "web", "api")).rejects.toThrow("exit:0");
    expect(order).toEqual(["pull", "ensure", "migrate", "up"]);
    expect(migrateBeforeApiUpdate).toHaveBeenCalledWith({ deps: false });

    await expect(update("api")).rejects.toThrow("exit:0");
    expect(migrateBeforeApiUpdate).toHaveBeenLastCalledWith({ deps: true });
  });

  it("starts the dependencies before the migration stops the API", async () => {
    webDependsOnRunner();
    const order: string[] = [];
    vi.mocked(dockerComposeStream).mockImplementation(async (args) => {
      order.push(args.at(-1) ?? "");
      return 0;
    });
    vi.mocked(migrateBeforeApiUpdate).mockImplementation(async () => {
      order.push("migrate");
      return 0;
    });
    await expect(update("web", "api")).rejects.toThrow("exit:0");
    expect(order).toEqual(["transitous-runner", "migrate", "web"]);
  });

  it("leaves the API and its database alone when a dependency does not start", async () => {
    webDependsOnRunner();
    vi.mocked(dockerComposeStream).mockResolvedValue(5);
    await expect(update("web", "api")).rejects.toThrow("exit:5");
    expect(migrateBeforeApiUpdate).not.toHaveBeenCalled();
  });

  it("recreates nothing when the migration step fails", async () => {
    vi.mocked(migrateBeforeApiUpdate).mockResolvedValue(1);
    await expect(update("--no-deps", "web", "api")).rejects.toThrow("exit:1");
    expect(pulls()).toEqual([["api", "web"]]);
    expect(dockerComposeStream).not.toHaveBeenCalled();
  });

  it("does not migrate when the API is not among the services", async () => {
    await expect(update("web")).rejects.toThrow("exit:0");
    expect(migrateBeforeApiUpdate).not.toHaveBeenCalled();
  });
});
