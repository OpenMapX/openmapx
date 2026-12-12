import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
  EngineImageUnreadableError,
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
  respondWhen(matches: (argv: string[]) => boolean, stdout: string | Error): void;
}

function fakeDocker(): FakeDocker {
  const calls: string[][] = [];
  const answers: { matches: (argv: string[]) => boolean; stdout: string | Error }[] = [];
  const run = async (args: string[]) => {
    calls.push([...args]);
    const answer = answers.find((entry) => entry.matches(args));
    if (!answer && args[0] === "image" && args[1] === "inspect" && args.length === 3) return "[]\n";
    if (!answer) throw Error(`Unexpected docker ${args.join(" ")}`);
    if (answer.stdout instanceof Error) throw answer.stdout;
    return answer.stdout;
  };
  return Object.assign(run, {
    calls: () => calls,
    respondWhen: (matches: (argv: string[]) => boolean, stdout: string | Error) => {
      answers.push({ matches, stdout });
    },
  });
}

const isLeftoverListing = (argv: string[]) => argv[0] === "ps";

/** No probe container is left from an earlier probe. */
function noLeftovers(docker: FakeDocker): void {
  docker.respondWhen(isLeftoverListing, "");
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
  noLeftovers(run);
  run.respondWhen((argv) => argv.join(" ").includes("-mindepth 2 -maxdepth 3"), listing);
}

const noSuchImage = () => Error("Error response from daemon: No such image: example/postgis:19");
const daemonDown = () =>
  Error("Cannot connect to the Docker daemon at unix:///var/run/docker.sock");
/** Reads volume `v` of postgis with the current image. */
const probeVolume = (docker: FakeDocker = run) =>
  readVolumePostgresMajors({
    serviceId: "postgis",
    volumeName: "v",
    inspectImage: current,
    run: docker,
  });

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
  it("refuses a missing probe image without pulling it or running a container", async () => {
    noLeftovers(run);
    run.respondWhen(
      (args) => args[0] === "image" && args[1] === "inspect" && args.length === 3,
      Error("No such image"),
    );
    await expect(probeVolume()).rejects.toThrow("could not inspect the database volume of postgis");
    expect(run.calls().map((args) => args.slice(0, 3))).toEqual([
      ["ps", "--all", "--quiet"],
      ["image", "inspect", "example/postgis:18"],
    ]);
  });
  it("finds PG_VERSION in the PostgreSQL 18 layout from a labelled, hardened container without network", async () => {
    noLeftovers(run);
    run.respondWhen((argv) => argv.join(" ").includes("-mindepth 2 -maxdepth 3"), "18\n");
    await expect(
      readVolumePostgresMajors({
        serviceId: "postgis",
        volumeName: "openmapx_openmapx-pgdata",
        inspectImage: current,
        run,
      }),
    ).resolves.toEqual([18]);
    const probe = run.calls().find((argv) => argv[0] === "run") ?? [];
    expect(probe.slice(0, probe.indexOf(current))).toEqual([
      "run",
      "--pull=never",
      "--rm",
      "--label",
      "openmapx.engine-probe=postgis",
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--cap-add",
      "DAC_READ_SEARCH",
      "--security-opt",
      "no-new-privileges",
      "-v",
      "openmapx_openmapx-pgdata:/data:ro",
      "--entrypoint",
      "sh",
    ]);
    const script = probe.at(-1) ?? "";
    expect(probe.slice(probe.indexOf(current))).toEqual([current, "-c", script]);
    // The container ends itself when the read hangs, whether or not its caller is still there.
    expect(script).toMatch(/; timeout \d+ find \/data -mindepth 2 -maxdepth 3 -name PG_VERSION /);
  });

  it("names the command a candidate image lacks, and the probe's failure, as the reason it cannot inspect the volume", async () => {
    // The probe's own script, run by a shell that finds `find` and `head` but no `timeout`.
    const bin = mkdtempSync(join(tmpdir(), "openmapx-pg-guard-bin-"));
    roots.push(bin);
    for (const tool of ["find", "head"])
      symlinkSync(
        execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim(),
        join(bin, tool),
      );
    const shell = fakeDocker();
    noLeftovers(shell);
    const withoutTimeout: FakeDocker = Object.assign(
      async (args: string[]) =>
        args[0] === "run"
          ? execFileSync("/bin/sh", ["-c", args.at(-1) ?? ""], {
              encoding: "utf8",
              env: { PATH: bin },
            })
          : shell(args),
      { calls: shell.calls, respondWhen: shell.respondWhen },
    );
    await expect(probeVolume(withoutTimeout)).rejects.toThrow(
      `could not inspect the database volume of postgis: its image ${current} has no \`timeout\` command, which the probe of volume v needs`,
    );

    const failing = fakeDocker();
    noLeftovers(failing);
    failing.respondWhen((argv) => argv[0] === "run", Error("exit status 124"));
    await expect(probeVolume(failing)).rejects.toThrow(
      `could not inspect the database volume of postgis: the probe container of ${current} on volume v failed (exit status 124)`,
    );
  });

  it("removes stopped probe containers an earlier probe left behind, never a running one", async () => {
    run.respondWhen(isLeftoverListing, "aaaaaaaaaaaa\nbbbbbbbbbbbb\n");
    run.respondWhen((argv) => argv[0] === "rm", "");
    run.respondWhen((argv) => argv[0] === "run", "18\n");
    await expect(probeVolume()).resolves.toEqual([18]);
    expect(run.calls().map((argv) => argv.join(" "))).toEqual([
      "ps --all --quiet --filter label=openmapx.engine-probe=postgis --filter status=exited --filter status=created --filter status=dead",
      "rm --force aaaaaaaaaaaa bbbbbbbbbbbb",
      "image inspect example/postgis:18",
      expect.stringMatching(/^run /),
    ]);
  });

  it("removes nothing when nothing is left, and tolerates a leftover that is already gone", async () => {
    noLeftovers(run);
    run.respondWhen((argv) => argv[0] === "run", "18\n");
    await probeVolume();
    expect(run.calls().some((argv) => argv[0] === "rm")).toBe(false);

    // Another caller removed the leftover between the listing and the removal.
    const raced = fakeDocker();
    let listings = 0;
    raced.respondWhen((argv) => isLeftoverListing(argv) && listings++ === 0, "aaaaaaaaaaaa\n");
    raced.respondWhen(isLeftoverListing, "");
    raced.respondWhen((argv) => argv[0] === "rm", Error("No such container: aaaaaaaaaaaa"));
    raced.respondWhen((argv) => argv[0] === "run", "18\n");
    await expect(probeVolume(raced)).resolves.toEqual([18]);
  });

  it("refuses to probe while a leftover it cannot remove remains", async () => {
    run.respondWhen(isLeftoverListing, "aaaaaaaaaaaa\n");
    run.respondWhen(
      (argv) => argv[0] === "rm",
      Error("removal of container is already in progress"),
    );
    await expect(probeVolume()).rejects.toThrow(
      "could not inspect the database volume of postgis: a stopped probe container of postgis cannot be removed",
    );
    expect(run.calls().some((argv) => argv[0] === "run")).toBe(false);
  });

  it("reads every cluster's major, an old-style version among them, and refuses an unreadable one", async () => {
    noLeftovers(run);
    run.respondWhen(() => true, "9.6\n18\n18\n");
    await expect(probeVolume()).resolves.toEqual([9, 18]);
    const other = fakeDocker();
    noLeftovers(other);
    other.respondWhen(() => true, "eighteen\n");
    await expect(probeVolume(other)).rejects.toThrow(/unreadable PG_VERSION/);
  });

  it.each(["valid", "empty", "unreadable"])(
    "probes separate PG_VERSION lines with a %s marker",
    async (kind) => {
      // The probe's own script, run by a shell over a directory standing in for the volume.
      const volume = mkdtempSync(join(tmpdir(), "openmapx-pg-guard-volume-"));
      roots.push(volume);
      mkdirSync(join(volume, "18", "docker"), { recursive: true });
      mkdirSync(join(volume, "19", "docker"), { recursive: true });
      writeFileSync(join(volume, "18", "docker", "PG_VERSION"), "18");
      writeFileSync(join(volume, "19", "docker", "PG_VERSION"), "19");
      const shell = fakeDocker();
      noLeftovers(shell);
      const viaShell: FakeDocker = Object.assign(
        async (args: string[]) => {
          if (args[0] !== "run") return shell(args);
          const script = (args.at(-1) ?? "").replace(" /data ", ` ${volume} `);
          return execFileSync("sh", ["-c", script], { encoding: "utf8" });
        },
        { calls: shell.calls, respondWhen: shell.respondWhen },
      );
      const marker = join(volume, "19", "docker", "PG_VERSION");
      if (kind === "valid") {
        await expect(probeVolume(viaShell)).resolves.toEqual([18, 19]);
        return;
      }
      if (kind === "empty") writeFileSync(marker, "");
      else {
        rmSync(marker);
        symlinkSync("missing", marker);
      }
      await expect(probeVolume(viaShell)).rejects.toThrow("unreadable PG_VERSION");
    },
  );

  it("reads PG_MAJOR from the image's configuration, and null when the configuration sets none", async () => {
    run.respondWhen(isInspectOf(candidate), env(19));
    run.respondWhen(isInspectOf("example/redis:8"), JSON.stringify(["PATH=/usr/bin"]));
    await expect(readImagePostgresMajor(candidate, run)).resolves.toBe(19);
    await expect(readImagePostgresMajor("example/redis:8", run)).resolves.toBeNull();
    expect(run.calls()[0]).toEqual([
      "image",
      "inspect",
      "--format",
      "{{json .Config.Env}}",
      candidate,
    ]);
  });

  it.each([
    ["an image Docker does not have", noSuchImage()],
    ["a daemon error", daemonDown()],
    ["output that is not JSON", "<no value>"],
    ["output that is not a list", JSON.stringify({ PG_MAJOR: "19" })],
    ["a PG_MAJOR that is not a number", JSON.stringify(["PG_MAJOR=nineteen"])],
  ])("refuses to read an image's major from %s", async (_kind, answer) => {
    run.respondWhen(isInspectOf(candidate), answer);
    await expect(readImagePostgresMajor(candidate, run)).rejects.toBeInstanceOf(
      EngineImageUnreadableError,
    );
  });
});

describe("engineHolds", () => {
  const databaseRender = (image: string) => ({
    postgis: { image, volumes: ["openmapx_openmapx-pgdata"] },
  });
  beforeEach(async () => {
    await commitConfigurationGeneration(commitOptions([database("18")]));
  });

  it("holds a service whose volume holds only another major at the current generation's image", async () => {
    engines("18\n");
    await expect(
      engineHolds({ infraDir, candidateServices: databaseRender(candidate), run }),
    ).resolves.toEqual([
      { serviceId: "postgis", imageMajor: 19, foundMajors: [18], heldImage: current },
    ]);
    const probe = run.calls().find((argv) => argv[0] === "run");
    expect(probe).toEqual(expect.arrayContaining(["-v", "openmapx_openmapx-pgdata:/data:ro"]));
  });

  it("does not hold once the volume holds a cluster of the image's major", async () => {
    engines("18\n19\n");
    await expect(
      engineHolds({ infraDir, candidateServices: databaseRender(candidate), run }),
    ).resolves.toEqual([]);
  });

  it("never holds a fresh volume and starts no container for a volume Docker does not have", async () => {
    engines("", "openmapx_openmapx-pgdata-other\n");
    await expect(
      engineHolds({ infraDir, candidateServices: databaseRender(candidate), run }),
    ).resolves.toEqual([]);
    expect(run.calls().some((argv) => argv[0] === "run")).toBe(false);
  });

  it("reads no volume when the major does not change, and nothing for an unchanged image", async () => {
    run.respondWhen(isInspectOf("example/postgis:18-3.7"), env(18));
    run.respondWhen(isInspectOf(current), env(18));
    await expect(
      engineHolds({ infraDir, candidateServices: databaseRender("example/postgis:18-3.7"), run }),
    ).resolves.toEqual([]);
    expect(run.calls().map((argv) => argv[0])).toEqual(["image", "image"]);
    run.calls().length = 0;
    await expect(
      engineHolds({ infraDir, candidateServices: databaseRender(current), run }),
    ).resolves.toEqual([]);
    expect(run.calls()).toEqual([]);
  });

  it("holds nothing for an image without PG_MAJOR, or before the first generation", async () => {
    run.respondWhen(isInspectOf(candidate), JSON.stringify(["PATH=/usr/bin"]));
    await expect(
      engineHolds({ infraDir, candidateServices: databaseRender(candidate), run }),
    ).resolves.toEqual([]);
    const empty = mkdtempSync(join(tmpdir(), "openmapx-pg-guard-empty-"));
    roots.push(empty);
    await expect(
      engineHolds({ infraDir: empty, candidateServices: databaseRender(candidate), run }),
    ).resolves.toEqual([]);
  });

  describe.each([
    ["an image Docker does not have", noSuchImage()],
    ["a daemon error", daemonDown()],
    ["unreadable output", "<no value>"],
  ])("when the candidate cannot be inspected (%s)", (_kind, answer) => {
    it("refuses the render of a service whose current image is a PostgreSQL image", async () => {
      run.respondWhen(isInspectOf(candidate), answer);
      run.respondWhen(isInspectOf(current), env(18));
      const refused = engineHolds({ infraDir, candidateServices: databaseRender(candidate), run });
      await expect(refused).rejects.toBeInstanceOf(EngineImageUnreadableError);
      await expect(refused).rejects.toThrow(
        "The image example/postgis:19 of postgis cannot be read to check its PostgreSQL major. Pull it and apply again.",
      );
      expect(run.calls().some((argv) => argv[0] === "run")).toBe(false);
    });

    it("refuses it as well when the current image cannot be read either", async () => {
      run.respondWhen(isInspectOf(candidate), answer);
      run.respondWhen(isInspectOf(current), noSuchImage());
      await expect(
        engineHolds({ infraDir, candidateServices: databaseRender(candidate), run }),
      ).rejects.toBeInstanceOf(EngineImageUnreadableError);
    });

    it("does not refuse a service whose current image sets no PG_MAJOR", async () => {
      run.respondWhen(isInspectOf(candidate), answer);
      run.respondWhen(isInspectOf(current), JSON.stringify(["PATH=/usr/bin"]));
      await expect(
        engineHolds({ infraDir, candidateServices: databaseRender(candidate), run }),
      ).resolves.toEqual([]);
    });

    it("leaves it undecided for a plan, which pulls the candidate before apply decides", async () => {
      run.respondWhen(isInspectOf(candidate), answer);
      await expect(
        engineHolds({
          infraDir,
          candidateServices: databaseRender(candidate),
          run,
          unreadableCandidate: "undecided",
        }),
      ).resolves.toEqual([]);
      expect(run.calls()).toEqual([
        ["image", "inspect", "--format", "{{json .Config.Env}}", candidate],
      ]);
    });
  });

  it("still reads the volume when the current image cannot be read", async () => {
    run.respondWhen(isInspectOf(candidate), env(19));
    run.respondWhen(isInspectOf(current), noSuchImage());
    run.respondWhen(
      (argv) => argv[0] === "volume" && argv[1] === "ls",
      "openmapx_openmapx-pgdata\n",
    );
    noLeftovers(run);
    run.respondWhen((argv) => argv[0] === "run", "18\n");
    await expect(
      engineHolds({ infraDir, candidateServices: databaseRender(candidate), run }),
    ).resolves.toEqual([
      { serviceId: "postgis", imageMajor: 19, foundMajors: [18], heldImage: current },
    ]);
  });

  it("decides a plan's readable candidate as apply does", async () => {
    engines("18\n");
    await expect(
      engineHolds({
        infraDir,
        candidateServices: databaseRender(candidate),
        run,
        unreadableCandidate: "undecided",
      }),
    ).resolves.toEqual([
      { serviceId: "postgis", imageMajor: 19, foundMajors: [18], heldImage: current },
    ]);
  });

  it("refuses a commit of the agent whose candidate cannot be inspected", async () => {
    run.respondWhen(isInspectOf(candidate), noSuchImage());
    run.respondWhen(isInspectOf(current), env(18));
    await expect(holdEngineServices(commitOptions([database("19")]), run)).rejects.toBeInstanceOf(
      EngineImageUnreadableError,
    );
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

describe("enabling a database with retained volumes", () => {
  beforeEach(async () => {
    const disabled = commitOptions([database("18")]);
    disabled.input.selectedRoots = [];
    await commitConfigurationGeneration(disabled);
  });

  it("recovers a compatible hold after a subset render omits the database", async () => {
    engines("18");
    await commitConfigurationGeneration(commitOptions([database("18")]));
    const full = commitOptions([database("19")]);
    const held = await holdEngineServices(full, run);
    await commitConfigurationGeneration({
      ...full,
      services: held.services,
      engineHolds: held.holds,
    });
    const subset = commitOptions([database("19")]);
    subset.input.selectedRoots = [];
    await commitConfigurationGeneration(subset);
    expect(readEngineHolds(infraDir)).toEqual([]);
    const restored = await holdEngineServices(full, run);
    expect(restored.holds).toEqual(held.holds);
    expect(restored.services[0]?.manifest.container.tag).toBe("18");
  });

  it("suggests pulling an unreadable retained image before migrating", async () => {
    run.respondWhen(isInspectOf(current), noSuchImage());
    engines("18");
    await commitConfigurationGeneration(commitOptions([database("18")]));
    const subset = commitOptions([database("19")]);
    subset.input.selectedRoots = [];
    await commitConfigurationGeneration(subset);
    await expect(holdEngineServices(commitOptions([database("19")]), run)).rejects.toThrow(
      /Pull example\/postgis:18 and apply again.*migrate/,
    );
  });

  it("refuses a retained image whose major does not match the cluster", async () => {
    engines("17");
    await commitConfigurationGeneration(commitOptions([database("18")]));
    const subset = commitOptions([database("19")]);
    subset.input.selectedRoots = [];
    await commitConfigurationGeneration(subset);
    await expect(holdEngineServices(commitOptions([database("19")]), run)).rejects.toThrow(
      /migrate/,
    );
  });

  it("refuses a different major on the candidate volume when no current image can be held", async () => {
    engines("18");
    await expect(holdEngineServices(commitOptions([database("19")]), run)).rejects.toThrow(
      /postgis.*18.*19.*migrate/i,
    );
    expect(run.calls().find((args) => args[0] === "run")).toContain(
      "openmapx_openmapx-pgdata:/data:ro",
    );
  });

  it.each([
    ["", ""],
    ["", "openmapx_openmapx-pgdata"],
    ["19", "openmapx_openmapx-pgdata"],
  ])("allows an absent, empty or compatible volume (%s, %s)", async (listing, volumes) => {
    engines(listing, volumes);
    await expect(holdEngineServices(commitOptions([database("19")]), run)).resolves.toMatchObject({
      holds: [],
    });
    expect(run.calls().some((args) => args[0] === "run")).toBe(Boolean(volumes));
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
