import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commitConfigurationGeneration } from "../configuration-generation";
import { configurationGenerationBasePath } from "../deployment";
import { composeConfigHashReader, readComposeConfigHashes, serviceDrift } from "../service-drift";
import type { LoadedService } from "../types";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function service(id: string): LoadedService {
  return {
    manifest: {
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      container: { image: `example/${id}`, tag: "1" },
    },
    directory: `/trusted/services/${id}`,
    isBuiltIn: true,
    enabled: false,
  };
}

const genImage = `sha256:${"a".repeat(64)}`;
const otherImage = `sha256:${"f".repeat(64)}`;
const genHash = "c".repeat(64);

async function generation(recorded: Record<string, string> = { alpha: genImage, beta: genImage }) {
  const root = mkdtempSync(join(tmpdir(), "openmapx-drift-"));
  roots.push(root);
  const infraDir = join(root, "infra", "docker");
  mkdirSync(infraDir, { recursive: true, mode: 0o755 });
  const { revisionId } = await commitConfigurationGeneration({
    infraDir,
    services: [service("alpha"), service("beta"), service("gamma")],
    input: {
      domain: "maps.example.test",
      selectedRoots: ["alpha", "beta"],
      serviceConfigs: [],
      integrationConfigs: [],
      serviceSecrets: [],
    },
    imageIds: async () => recorded,
  });
  return { root, infraDir, revisionId };
}

describe("service drift against the current generation", () => {
  it.each([
    ["no container", { containerId: null, imageId: null, configHash: null }, "missing"],
    ["other hash", { containerId: "c", imageId: genImage, configHash: "old" }, "definition"],
    ["other image", { containerId: "c", imageId: otherImage, configHash: genHash }, "image"],
    ["both", { containerId: "c", imageId: otherImage, configHash: "old" }, "definition"],
    ["same", { containerId: "c", imageId: genImage, configHash: genHash }, "current"],
  ] as const)("%s", async (_name, container, expected) => {
    const { infraDir } = await generation();
    const drift = await serviceDrift(infraDir, [{ serviceId: "alpha", ...container }], {
      readHashes: async () => ({ alpha: genHash }),
    });
    expect(drift.alpha).toBe(expected);
  });

  it("ignores the image rule for a service without a recorded id", async () => {
    const { infraDir } = await generation({});
    const drift = await serviceDrift(
      infraDir,
      [{ serviceId: "alpha", containerId: "c", imageId: otherImage, configHash: genHash }],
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
        { serviceId: "alpha", containerId: "c", imageId: genImage, configHash: genHash },
        { serviceId: "gamma", containerId: "g", imageId: genImage, configHash: "old" },
      ],
      {
        revisionId,
        readHashes: async (_infraDir, revision, ids) => {
          expect(revision).toBe(revisionId);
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
    const { infraDir } = await generation();
    await expect(
      serviceDrift(
        infraDir,
        [{ serviceId: "alpha", containerId: "c", imageId: genImage, configHash: genHash }],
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
    })(infraDir, revisionId, ["alpha"]);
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

describe("service drift against an uncommitted render", () => {
  it("compares with the render's own hashes and image ids", async () => {
    const root = mkdtempSync(join(tmpdir(), "openmapx-drift-render-"));
    roots.push(root);
    const composeFile = join(root, "docker-compose.generated.yml");
    writeFileSync(
      composeFile,
      "services:\n  alpha:\n    image: example/alpha:1\n  beta:\n    image: example/beta:1\n",
    );
    const composeArgs = ["compose", "--project-directory", root, "-f", composeFile];
    const asked: { args: readonly string[]; ids: readonly string[] }[] = [];
    const drift = await serviceDrift(
      join(root, "unused"),
      [
        { serviceId: "alpha", containerId: "c", imageId: genImage, configHash: genHash },
        { serviceId: "beta", containerId: "d", imageId: genImage, configHash: genHash },
      ],
      {
        composeFile,
        composeArgs,
        imageIds: { alpha: genImage, beta: otherImage },
        readHashes: async (args, ids) => {
          asked.push({ args, ids });
          return { alpha: genHash, beta: genHash };
        },
      },
    );
    expect(drift).toEqual({ alpha: "current", beta: "image" });
    expect(asked).toEqual([{ args: composeArgs, ids: ["alpha", "beta"] }]);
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
