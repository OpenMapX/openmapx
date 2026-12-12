import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { commitConfigurationGeneration } from "../configuration-generation";
import { configurationGenerationBasePath } from "../deployment";
import {
  composeConfigHashReader,
  convergeNoteText,
  convergeTargets,
  type DriftContainer,
  readComposeConfigHashes,
  serviceDrift,
} from "../service-drift";
import type { LoadedService } from "../types";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function service(id: string, tag = "1"): LoadedService {
  return {
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      container: { image: `example/${id}`, tag },
    },
    directory: `/trusted/services/${id}`,
    isBuiltIn: true,
    enabled: false,
  };
}

/** A service that binds a file inside the generation, as Traefik binds its traefik.yml. */
function edge(tag = "1"): LoadedService {
  const loaded = service("edge", tag);
  loaded.manifest.bindMounts = [
    {
      source: "@infra:state/ops-agent/configuration/current/traefik/traefik.yml",
      target: "/etc/edge/edge.yml",
      readOnly: true,
    },
  ];
  return loaded;
}

const genImage = `sha256:${"a".repeat(64)}`;
const otherImage = `sha256:${"f".repeat(64)}`;
const genHash = "c".repeat(64);

function newInfraDir(): string {
  const root = mkdtempSync(join(tmpdir(), "openmapx-drift-"));
  roots.push(root);
  const infraDir = join(root, "infra", "docker");
  mkdirSync(infraDir, { recursive: true, mode: 0o755 });
  return infraDir;
}

async function commit(
  infraDir: string,
  loaded: LoadedService[],
  selectedRoots: string[],
  recorded: Record<string, string> = {},
): Promise<string> {
  const { revisionId } = await commitConfigurationGeneration({
    infraDir,
    services: loaded,
    input: {
      domain: "maps.example.test",
      selectedRoots,
      serviceConfigs: [],
      integrationConfigs: [],
      serviceSecrets: [],
    },
    imageIds: async () => recorded,
  });
  return revisionId;
}

async function generation(recorded: Record<string, string> = { alpha: genImage, beta: genImage }) {
  const infraDir = newInfraDir();
  const revisionId = await commit(
    infraDir,
    [service("alpha"), service("beta"), service("gamma")],
    ["alpha", "beta"],
    recorded,
  );
  return { infraDir, revisionId };
}

/**
 * `docker compose config --hash` as Compose computes it for this purpose: a
 * relative bind source resolves against the project directory before hashing.
 */
async function emulatedCompose(args: readonly string[]): Promise<string> {
  const projectDirectory = args[args.indexOf("--project-directory") + 1] ?? "";
  const file = args[args.indexOf("-f") + 1] ?? "";
  const defined = (parseYaml(readFileSync(file, "utf8")) as { services: Record<string, unknown> })
    .services;
  return (args.at(-1) ?? "")
    .split(",")
    .map((id) => {
      const resolved = JSON.stringify(defined[id]).replaceAll('"./', `"${projectDirectory}/`);
      return `${id} ${createHash("sha256").update(resolved).digest("hex")}\n`;
    })
    .join("");
}

describe("service drift against the current generation", () => {
  it.each([
    ["no container", { containerId: null, imageId: null, configHash: null }, "missing"],
    ["unknown hash", { containerId: "c", imageId: genImage, configHash: null }, undefined],
    ["known image drift", { containerId: "c", imageId: otherImage, configHash: null }, "image"],
    ["other hash", { containerId: "c", imageId: genImage, configHash: "old" }, "definition"],
    ["other image", { containerId: "c", imageId: otherImage, configHash: genHash }, "image"],
    ["both", { containerId: "c", imageId: otherImage, configHash: "old" }, "definition"],
    ["same", { containerId: "c", imageId: genImage, configHash: genHash }, "current"],
  ] as const)("%s", async (_name, container, expected) => {
    const { infraDir, revisionId } = await generation();
    const drift = await serviceDrift(infraDir, [{ serviceId: "alpha", revisionId, ...container }], {
      readHashes: async () => ({ alpha: genHash }),
    });
    expect(drift.alpha).toBe(expected);
  });

  it("ignores the image rule for a service without a recorded id", async () => {
    const { infraDir, revisionId } = await generation({});
    const drift = await serviceDrift(
      infraDir,
      [
        {
          serviceId: "alpha",
          revisionId,
          containerId: "c",
          imageId: otherImage,
          configHash: genHash,
        },
      ],
      { readHashes: async () => ({ alpha: genHash }) },
    );
    expect(drift.alpha).toBe("current");
  });

  it("reports an enabled service the caller has no container for as missing and leaves out services the generation does not enable", async () => {
    const { infraDir, revisionId } = await generation();
    const asked: string[][] = [];
    const drift = await serviceDrift(
      infraDir,
      [
        {
          serviceId: "alpha",
          revisionId,
          containerId: "c",
          imageId: genImage,
          configHash: genHash,
        },
        { serviceId: "gamma", revisionId, containerId: "g", imageId: genImage, configHash: "old" },
      ],
      {
        revisionId,
        readHashes: async (_infraDir, revision, base, ids) => {
          expect(revision).toBe(revisionId);
          expect(base).toBe(revisionId);
          asked.push([...ids]);
          return { alpha: genHash };
        },
      },
    );
    expect(drift).toEqual({ alpha: "current", beta: "missing" });
    expect(asked).toEqual([["alpha"]]);
  });

  it("reads no hash when no enabled service has a container", async () => {
    const { infraDir } = await generation();
    const drift = await serviceDrift(infraDir, [], {
      readHashes: async () => {
        throw new Error("no hash read expected");
      },
    });
    expect(drift).toEqual({ alpha: "missing", beta: "missing" });
  });

  it("fails when the hash reader leaves out a service that has a container", async () => {
    const { infraDir, revisionId } = await generation();
    await expect(
      serviceDrift(
        infraDir,
        [
          {
            serviceId: "alpha",
            revisionId,
            containerId: "c",
            imageId: genImage,
            configHash: genHash,
          },
        ],
        { readHashes: async () => ({}) },
      ),
    ).rejects.toThrow();
  });

  it("hashes a committed generation with the Compose arguments it was brought up with", async () => {
    const { infraDir, revisionId } = await generation();
    const calls: string[][] = [];
    const hashes = await composeConfigHashReader(async (args) => {
      calls.push([...args]);
      return `alpha ${genHash}\n`;
    })(infraDir, revisionId, revisionId, ["alpha"]);
    expect(hashes).toEqual({ alpha: genHash });
    const [args] = calls;
    expect(args?.slice(0, 5)).toEqual([
      "compose",
      "--project-name",
      "openmapx",
      "--project-directory",
      configurationGenerationBasePath(realpathSync(infraDir), revisionId),
    ]);
    expect(args?.slice(-3)).toEqual(["config", "--hash", "alpha"]);
  });
});

describe("service drift of containers an earlier generation created", () => {
  /** The label Compose wrote when generation `revisionId` brought the service up. */
  async function createdBy(infraDir: string, revisionId: string, serviceId: string) {
    const hashes = await composeConfigHashReader(emulatedCompose)(
      infraDir,
      revisionId,
      revisionId,
      [serviceId],
    );
    return {
      serviceId,
      revisionId,
      containerId: `container-${serviceId}`,
      imageId: genImage,
      configHash: hashes[serviceId] ?? null,
    } satisfies DriftContainer;
  }

  it("reads current for a service binding a generation file that a later commit did not recreate", async () => {
    const infraDir = newInfraDir();
    const first = await commit(infraDir, [edge(), service("alpha")], ["edge"]);
    const container = await createdBy(infraDir, first, "edge");
    const second = await commit(infraDir, [edge(), service("alpha")], ["edge", "alpha"]);
    expect(second).not.toBe(first);
    const generationFile = readFileSync(
      join(configurationGenerationBasePath(infraDir, second), "docker-compose.generated.yml"),
      "utf8",
    );
    expect(generationFile).toContain("./traefik/traefik.yml");
    const calls: string[][] = [];
    const drift = await serviceDrift(infraDir, [container], {
      readHashes: composeConfigHashReader(async (args) => {
        calls.push([...args]);
        return emulatedCompose(args);
      }),
    });
    expect(drift).toEqual({ edge: "current", alpha: "missing" });
    expect(calls[0]).toEqual(
      expect.arrayContaining([
        "--project-directory",
        configurationGenerationBasePath(realpathSync(infraDir), first),
      ]),
    );
    // Hashed with the current generation's own project directory, it would differ.
    const own = await composeConfigHashReader(emulatedCompose)(infraDir, second, second, ["edge"]);
    expect(own.edge).not.toBe(container.configHash);
  });

  it("still reads definition when the service's definition changed", async () => {
    const infraDir = newInfraDir();
    const first = await commit(infraDir, [edge(), service("alpha")], ["edge"]);
    const container = await createdBy(infraDir, first, "edge");
    await commit(infraDir, [edge("2"), service("alpha")], ["edge"]);
    const drift = await serviceDrift(infraDir, [container], {
      readHashes: composeConfigHashReader(emulatedCompose),
    });
    expect(drift).toEqual({ edge: "definition" });
  });

  it("gives no reading for a container whose creating generation is unknown or gone", async () => {
    const { infraDir } = await generation();
    const asked: string[] = [];
    const drift = await serviceDrift(
      infraDir,
      [
        {
          serviceId: "alpha",
          revisionId: null,
          containerId: "c",
          imageId: genImage,
          configHash: genHash,
        },
        {
          serviceId: "beta",
          revisionId: `cfg1_${"z".repeat(43)}`,
          containerId: "d",
          imageId: genImage,
          configHash: genHash,
        },
      ],
      {
        readHashes: async (_infraDir, _revision, base, ids) => {
          asked.push(base, ...ids);
          return Object.fromEntries(ids.map((id) => [id, genHash]));
        },
      },
    );
    expect(drift).toEqual({});
    expect(asked).toEqual([]);
  });
});

describe("service drift against an uncommitted render", () => {
  function render() {
    const root = mkdtempSync(join(tmpdir(), "openmapx-drift-render-"));
    roots.push(root);
    const composeFile = join(root, "docker-compose.generated.yml");
    writeFileSync(
      composeFile,
      "services:\n  alpha:\n    image: example/alpha:1\n  beta:\n    image: example/beta:1\n",
    );
    const containers: DriftContainer[] = [
      {
        serviceId: "alpha",
        revisionId: null,
        containerId: "c",
        imageId: genImage,
        configHash: genHash,
      },
      {
        serviceId: "beta",
        revisionId: null,
        containerId: "d",
        imageId: genImage,
        configHash: genHash,
      },
    ];
    return { root, composeFile, containers };
  }

  it("compares with the render's own hashes and image ids", async () => {
    const { root, composeFile, containers } = render();
    const composeArgs = ["compose", "--project-directory", root, "-f", composeFile];
    const asked: { args: readonly string[]; ids: readonly string[] }[] = [];
    const drift = await serviceDrift(join(root, "unused"), containers, {
      composeFile,
      composeArgs,
      imageIds: { alpha: genImage, beta: otherImage },
      readHashes: async (args, ids) => {
        asked.push({ args, ids });
        return { alpha: genHash, beta: genHash };
      },
    });
    expect(drift).toEqual({ alpha: "current", beta: "image" });
    expect(asked).toEqual([{ args: composeArgs, ids: ["alpha", "beta"] }]);
  });

  it.each([
    ["another file", (root: string, _file: string) => ["-f", join(root, "other.yml")]],
    ["no file", () => []],
    ["a second file", (root: string, file: string) => ["-f", file, "-f", join(root, "x.yml")]],
    ["the file through --file=", (root: string) => [`--file=${join(root, "other.yml")}`]],
  ])("refuses Compose arguments that name %s", async (_name, files) => {
    const { root, composeFile, containers } = render();
    await expect(
      serviceDrift(join(root, "unused"), containers, {
        composeFile,
        composeArgs: ["compose", "--project-directory", root, ...files(root, composeFile)],
        imageIds: {},
        readHashes: async () => {
          throw new Error("no hash read expected");
        },
      }),
    ).rejects.toThrow(/compose file/);
  });
});

describe("reading Compose config hashes", () => {
  it("runs config --hash for the named services and parses one line per service", async () => {
    const calls: string[][] = [];
    const hashes = await readComposeConfigHashes(
      ["compose", "-f", "x.yml"],
      ["alpha", "beta"],
      async (args) => {
        calls.push([...args]);
        return `alpha ${genHash}\nbeta ${"d".repeat(64)}\n`;
      },
    );
    expect(calls).toEqual([["compose", "-f", "x.yml", "config", "--hash", "alpha,beta"]]);
    expect(hashes).toEqual({ alpha: genHash, beta: "d".repeat(64) });
  });

  it.each([
    ["a malformed line", `alpha ${genHash}\n{"services":{}}\n`],
    ["a service it did not ask for", `alpha ${genHash}\ngamma ${genHash}\n`],
    ["a missing service", `alpha ${genHash}\n`],
    ["a repeated service", `alpha ${genHash}\nalpha ${genHash}\nbeta ${genHash}\n`],
  ])("refuses output with %s", async (_name, stdout) => {
    await expect(
      readComposeConfigHashes(["compose"], ["alpha", "beta"], async () => stdout),
    ).rejects.toThrow();
  });

  it("refuses a service id that is not a component id", async () => {
    await expect(
      readComposeConfigHashes(["compose"], ["alpha,beta"], async () => ""),
    ).rejects.toThrow();
  });
});

describe("convergeTargets", () => {
  const running = (...ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, "running" as const]));

  it("converges running services whose definition or image drifted, and lists the others", () => {
    expect(
      convergeTargets(
        ["api", "martin", "pelias", "redis", "valhalla", "web"],
        { martin: "definition", api: "image", web: "current", pelias: "missing", redis: "image" },
        { ...running("api", "martin", "web", "valhalla"), redis: "stopped" },
      ),
    ).toEqual({
      converge: ["api", "martin"],
      deferred: [],
      leftAlone: [
        { id: "pelias", reason: "no-container" },
        { id: "redis", reason: "stopped" },
        { id: "valhalla", reason: "unread" },
      ],
    });
  });

  it("recreates a crash-looping service, but replaces a protected one only while it runs", () => {
    expect(
      convergeTargets(
        ["api", "martin", "osrm", "photon", "valhalla", "web"],
        {
          martin: "definition",
          osrm: "image",
          api: "definition",
          web: "image",
          photon: "definition",
          valhalla: "image",
        },
        {
          martin: "restarting",
          osrm: "created",
          api: "restarting",
          web: "created",
          photon: "paused",
          valhalla: "unknown",
        },
      ),
    ).toEqual({
      converge: ["martin", "osrm"],
      deferred: [],
      leftAlone: [
        { id: "api", reason: "not-running" },
        { id: "photon", reason: "paused" },
        { id: "valhalla", reason: "state-unknown" },
        { id: "web", reason: "not-running" },
      ],
    });
  });

  it("leaves a restarting data-manager alone, as the maintenance needs it running", () => {
    expect(
      convergeTargets(
        ["data-manager"],
        { "data-manager": "image" },
        { "data-manager": "restarting" },
      ),
    ).toEqual({
      converge: [],
      deferred: [],
      leftAlone: [{ id: "data-manager", reason: "not-running" }],
    });
  });

  it("words each reason for the operator", () => {
    expect(convergeNoteText("stopped")).toBe("not started, because its container is stopped");
    expect(convergeNoteText("coordinator")).toBe(
      "recreated by a later converge, once no other service drifts",
    );
  });

  it("leaves data-manager to a converge of its own while other services drift", () => {
    expect(
      convergeTargets(
        ["data-manager", "martin"],
        { "data-manager": "definition", martin: "image" },
        running("data-manager", "martin"),
      ),
    ).toMatchObject({
      converge: ["martin"],
      deferred: [{ id: "data-manager", reason: "coordinator" }],
    });
    expect(
      convergeTargets(
        ["data-manager", "martin"],
        { "data-manager": "image", martin: "current" },
        running("data-manager", "martin"),
      ),
    ).toMatchObject({ converge: ["data-manager"], deferred: [] });
  });

  it("finds nothing to converge when every service is current", () => {
    expect(convergeTargets(["api"], { api: "current" }, running("api")).converge).toEqual([]);
  });
});
