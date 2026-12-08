import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  type CommitConfigurationOptions,
  commitConfigurationGeneration,
  configurationGenerationComposeFile,
  currentConfigurationGeneration,
  GENERATION_ENGINE_HOLDS_FILE,
} from "../configuration-generation";
import {
  type DockerRunner,
  engineHolds,
  holdEngineServices,
  postgresMajorHold,
  readEngineHolds,
  readImagePostgresMajor,
  readVolumePostgresMajors,
} from "../postgres-major-guard";
import type { LoadedService } from "../types";

interface FakeDocker extends DockerRunner {
  calls(): string[][];
  respondWhen(matches: (argv: string[]) => boolean, stdout: string): void;
}

function fakeDocker(): FakeDocker {
  const calls: string[][] = [];
  const answers: { matches: (argv: string[]) => boolean; stdout: string }[] = [];
  const run = async (args: string[]) => {
    calls.push([...args]);
    const answer = answers.find((entry) => entry.matches(args));
    if (!answer) throw Error(`Unexpected docker ${args.join(" ")}`);
    return answer.stdout;
  };
  return Object.assign(run, {
    calls: () => calls,
    respondWhen: (matches: (argv: string[]) => boolean, stdout: string) => {
      answers.push({ matches, stdout });
    },
  });
}

const roots: string[] = [];
let infraDir: string;
let run: FakeDocker;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "openmapx-pg-guard-"));
  roots.push(root);
  infraDir = join(root, "infra", "docker");
  mkdirSync(infraDir, { recursive: true, mode: 0o755 });
  run = fakeDocker();
});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function database(tag: string): LoadedService {
  return {
    manifest: {
      id: "postgis",
      name: "postgis",
      version: "1.0.0",
      quality: "built-in",
      container: { image: "example/postgis", tag },
      volumes: [{ name: "openmapx-pgdata", mountAt: "/var/lib/postgresql" }],
    },
    directory: "/trusted/services/postgis",
    isBuiltIn: true,
    enabled: false,
  };
}

const commitOptions = (
  services: LoadedService[],
  extra: Partial<CommitConfigurationOptions> = {},
): CommitConfigurationOptions => ({
  infraDir,
  services,
  input: {
    domain: "maps.example.test",
    selectedRoots: ["postgis"],
    serviceConfigs: [],
    integrationConfigs: [],
    serviceSecrets: [],
  },
  release: null,
  ...extra,
});

const current = "example/postgis:18";
const candidate = "example/postgis:19";
const isInspectOf = (image: string) => (argv: string[]) =>
  argv[0] === "image" && argv[1] === "inspect" && argv.at(-1) === image;
const env = (major: number) => JSON.stringify(["PATH=/usr/bin", `PG_MAJOR=${major}`]);

/** Docker answers for a candidate of major 19 over a current image of major 18 and its volume's listing. */
function engines(listing: string, volumes = "openmapx_openmapx-pgdata\n"): void {
  run.respondWhen(isInspectOf(candidate), env(19));
  run.respondWhen(isInspectOf(current), env(18));
  run.respondWhen((argv) => argv[0] === "volume" && argv[1] === "ls", volumes);
  run.respondWhen((argv) => argv.join(" ").includes("-mindepth 2 -maxdepth 3"), listing);
}

describe("postgresMajorHold", () => {
  it.each([
    [[18], 19, true],
    [[18, 19], 19, false],
    [[], 19, false],
    [[19], 19, false],
  ])("found %o, image %i → held %s", (found, image, held) => {
    expect(postgresMajorHold("postgis", image, found)).toEqual({ held });
  });
});

describe("reading the majors", () => {
  it("finds PG_VERSION in the PostgreSQL 18 layout, read-only and without network", async () => {
    run.respondWhen((argv) => argv.join(" ").includes("-mindepth 2 -maxdepth 3"), "18\n");
    await expect(
      readVolumePostgresMajors({
        volumeName: "openmapx_openmapx-pgdata",
        inspectImage: current,
        run,
      }),
    ).resolves.toEqual([18]);
    expect(run.calls()[0]).toEqual(
      expect.arrayContaining([
        "--network",
        "none",
        "--read-only",
        "-v",
        "openmapx_openmapx-pgdata:/data:ro",
      ]),
    );
    expect(run.calls()[0]).toEqual(expect.arrayContaining(["--rm", "--pull", "never"]));
  });

  it("reads every cluster's major, an old-style version among them, and refuses an unreadable one", async () => {
    run.respondWhen(() => true, "9.6\n18\n18\n");
    await expect(
      readVolumePostgresMajors({ volumeName: "v", inspectImage: current, run }),
    ).resolves.toEqual([9, 18]);
    const other = fakeDocker();
    other.respondWhen(() => true, "eighteen\n");
    await expect(
      readVolumePostgresMajors({ volumeName: "v", inspectImage: current, run: other }),
    ).rejects.toThrow(/unreadable PG_VERSION/);
  });

  it("reads PG_MAJOR from the image's configuration, and null without it or without the image", async () => {
    run.respondWhen(isInspectOf(candidate), env(19));
    run.respondWhen(isInspectOf("example/redis:8"), JSON.stringify(["PATH=/usr/bin"]));
    await expect(readImagePostgresMajor(candidate, run)).resolves.toBe(19);
    await expect(readImagePostgresMajor("example/redis:8", run)).resolves.toBeNull();
    await expect(readImagePostgresMajor("example/missing:1", run)).resolves.toBeNull();
    expect(run.calls()[0]).toEqual([
      "image",
      "inspect",
      "--format",
      "{{json .Config.Env}}",
      candidate,
    ]);
  });
});

describe("engineHolds", () => {
  beforeEach(async () => {
    await commitConfigurationGeneration(commitOptions([database("18")]));
  });

  it("holds a service whose volume holds only another major at the current generation's image", async () => {
    engines("18\n");
    await expect(
      engineHolds({ infraDir, candidateImages: { postgis: candidate }, run }),
    ).resolves.toEqual([
      { serviceId: "postgis", imageMajor: 19, foundMajors: [18], heldImage: current },
    ]);
    const probe = run.calls().find((argv) => argv[0] === "run");
    expect(probe).toEqual(expect.arrayContaining(["-v", "openmapx_openmapx-pgdata:/data:ro"]));
  });

  it("does not hold once the volume holds a cluster of the image's major", async () => {
    engines("18\n19\n");
    await expect(
      engineHolds({ infraDir, candidateImages: { postgis: candidate }, run }),
    ).resolves.toEqual([]);
  });

  it("never holds a fresh volume and starts no container for a volume Docker does not have", async () => {
    engines("", "openmapx_openmapx-pgdata-other\n");
    await expect(
      engineHolds({ infraDir, candidateImages: { postgis: candidate }, run }),
    ).resolves.toEqual([]);
    expect(run.calls().some((argv) => argv[0] === "run")).toBe(false);
  });

  it("reads no volume when the major does not change, and nothing for an unchanged image", async () => {
    run.respondWhen(isInspectOf("example/postgis:18-3.7"), env(18));
    run.respondWhen(isInspectOf(current), env(18));
    await expect(
      engineHolds({ infraDir, candidateImages: { postgis: "example/postgis:18-3.7" }, run }),
    ).resolves.toEqual([]);
    expect(run.calls().map((argv) => argv[0])).toEqual(["image", "image"]);
    run.calls().length = 0;
    await expect(
      engineHolds({ infraDir, candidateImages: { postgis: current }, run }),
    ).resolves.toEqual([]);
    expect(run.calls()).toEqual([]);
  });

  it("holds nothing for an image without PG_MAJOR, or before the first generation", async () => {
    run.respondWhen(isInspectOf(candidate), JSON.stringify(["PATH=/usr/bin"]));
    await expect(
      engineHolds({ infraDir, candidateImages: { postgis: candidate }, run }),
    ).resolves.toEqual([]);
    const empty = mkdtempSync(join(tmpdir(), "openmapx-pg-guard-empty-"));
    roots.push(empty);
    await expect(
      engineHolds({ infraDir: empty, candidateImages: { postgis: candidate }, run }),
    ).resolves.toEqual([]);
  });

  it("renders a held service at the image the current generation pins, and commits the record", async () => {
    engines("18\n");
    const held = await holdEngineServices(commitOptions([database("19")]), run);
    expect(held.holds).toEqual([
      { serviceId: "postgis", imageMajor: 19, foundMajors: [18], heldImage: current },
    ]);
    const { revisionId } = await commitConfigurationGeneration(
      commitOptions(held.services, { engineHolds: held.holds }),
    );
    const compose = parseYaml(
      readFileSync(configurationGenerationComposeFile(infraDir, revisionId), "utf8"),
    );
    expect(compose.services.postgis.image).toBe(current);
    expect(readEngineHolds(infraDir)).toEqual(held.holds);
  });
});

describe("engine-holds.json", () => {
  const hold = { serviceId: "postgis", imageMajor: 19, foundMajors: [18], heldImage: current };
  const holdsFile = () =>
    join(
      dirname(
        configurationGenerationComposeFile(
          infraDir,
          currentConfigurationGeneration(infraDir) ?? "",
        ),
      ),
      GENERATION_ENGINE_HOLDS_FILE,
    );

  it("reads no hold from a generation without the record, nor before the first generation", async () => {
    expect(readEngineHolds(infraDir)).toEqual([]);
    await commitConfigurationGeneration(commitOptions([database("18")]));
    expect(readEngineHolds(infraDir)).toEqual([]);
  });

  it("is written owner-only and read ignoring fields a later release adds", async () => {
    await commitConfigurationGeneration(commitOptions([database("18")], { engineHolds: [hold] }));
    expect(JSON.parse(readFileSync(holdsFile(), "utf8"))).toEqual({ version: 1, holds: [hold] });
    chmodSync(holdsFile(), 0o600);
    writeFileSync(
      holdsFile(),
      JSON.stringify({ version: 1, laterField: true, holds: [{ ...hold, since: "later" }] }),
    );
    expect(readEngineHolds(infraDir)).toEqual([hold]);
  });

  it("refuses to commit a hold the record cannot hold", async () => {
    await expect(
      commitConfigurationGeneration(
        commitOptions([database("18")], { engineHolds: [{ ...hold, imageMajor: 0 }] }),
      ),
    ).rejects.toThrow();
  });
});
