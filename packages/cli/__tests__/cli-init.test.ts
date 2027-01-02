import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { loadConfiguredResourceAuthority } from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { RECOMMENDED_ONLINE_SERVICES } from "@openmapx/core/services/online-integrations";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initDirectory, initInstance, registerInitCommand } from "../src/commands/init";
import * as disk from "../src/lib/openfreemap-download";
import { invocationPath, resolveInvocationPath } from "../src/lib/paths";
import * as registry from "../src/lib/tachyon-registry";
import { registry as registryFixture, shard } from "./helpers/tachyon";

vi.mock("../src/lib/docker", async (original) => ({
  ...(await original<typeof import("../src/lib/docker")>()),
  dockerDaemonReachable: vi.fn(async () => true),
}));
const prompts = vi.hoisted(() => vi.fn());
vi.mock("node:readline/promises", () => ({
  createInterface: () => ({ question: prompts, close: () => {} }),
}));

const EXAMPLE = readFileSync(
  resolve(import.meta.dirname, "../../../infra/docker/.env.example"),
  "utf8",
);
const LAYOUT = ["state", "data", "secrets", "backups", "overrides", "catalog-pins"];

let base: string;
let dir: string;
let stderr: string;

function touch(path: string) {
  mkdirSync(resolve(path, ".."), { recursive: true });
  writeFileSync(path, "DOMAIN=kept.example\n", { mode: 0o600 });
}

/** The configuration generations a render would have written. */
function generations(instance: string): string[] {
  const root = join(instance, "infra/docker/state/host/configuration");
  return existsSync(root) ? readdirSync(root) : [];
}

/** The group id the tests give the Docker socket. */

async function runCli(args: string[]): Promise<{ code: number; stderr: string }> {
  const program = new Command();
  program.exitOverride();
  registerInitCommand(program);
  await program.parseAsync(args, { from: "user" });
  return { code: Number(process.exitCode ?? 0), stderr };
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "openmapx-init-")));
  dir = join(base, "srv/openmapx");
  mkdirSync(dir, { recursive: true });
  stderr = "";
  vi.spyOn(console, "error").mockImplementation((line: unknown) => {
    stderr += `${String(line)}\n`;
  });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", undefined);
  vi.stubEnv("INIT_CWD", undefined);
  vi.stubEnv("OPENMAPX_ROOT_DIR", undefined);
  process.exitCode = undefined;
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

describe("openmapx init", () => {
  it("does not select a BRouter region or schedule public Wikidata downloads on plain init", async () => {
    expect((await runCli(["init", dir])).code).toBe(0);
    const env = parseEnv(readFileSync(join(dir, "infra/docker/.env"), "utf8"));
    expect(env.SERVICE_BROUTER_REGION).toBeUndefined();
    expect(env.NOTABLE_PLACES_REFRESH_CRON ?? "off").toBe("off");
  });

  it.each(["local", "openfreemap"])("records explicit %s map selection", async (map) => {
    expect((await runCli(["init", dir, "--map", map])).code).toBe(0);
    const content = readFileSync(join(dir, "infra/docker/.env"), "utf8");
    expect(content).toContain(
      map === "local" ? "\nDATA_USE_LOCAL_QUERIES_ONLY=true\n" : "\nBASEMAP_PROVIDER=openfreemap\n",
    );
  });
  it.each([
    ["openfreemap", [], "0 2 1 * *"],
    ["openfreemap", ["--no-notable-places"], "off"],
    // Local queries promise little outside contact, so the download has to be asked for.
    ["local", [], "off"],
    ["local", ["--notable-places"], "0 2 1 * *"],
  ])("with the %s map and %j schedules notable places as %s", async (map, flags, cron) => {
    expect((await runCli(["init", dir, "--map", map, ...flags])).code).toBe(0);
    const env = parseEnv(readFileSync(join(dir, "infra/docker/.env"), "utf8"));
    expect(env.NOTABLE_PLACES_REFRESH_CRON).toBe(cron);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining(cron === "off" ? "Famous places left out" : "qlever.dev"),
    );
  });
  it("plans only the named country and towns without widening resource permissions", async () => {
    const catalogue = vi
      .spyOn(registry, "tachyonCatalog")
      .mockResolvedValue([
        { code: "nl", name: "nl.idx", bytes: 4000, date: "2026-10-01", sha256: "a".repeat(64) },
      ]);
    vi.spyOn(disk, "availableBytes").mockReturnValue(10 * 1024 ** 3);
    expect((await runCli(["init", dir, "--search", "NL", "--routing", "local"])).code).toBe(0);
    expect(catalogue).toHaveBeenCalledWith(["nl", "world"]);
    const env = readFileSync(join(dir, "infra/docker/.env"), "utf8");
    expect(loadConfiguredResourceAuthority(parseEnv(env))).toMatchObject({
      countries: new Set(),
      regions: new Set(),
    });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("download nl world"));
    expect(existsSync(join(dir, "infra/docker/data/tachyon"))).toBe(false);
  });
  it("stops a low disk plan before writing an environment", async () => {
    vi.spyOn(registry, "tachyonCatalog").mockResolvedValue([]);
    vi.spyOn(disk, "availableBytes").mockReturnValue(1);
    expect((await runCli(["init", dir, "--search", "nl"])).code).toBe(1);
    expect(existsSync(join(dir, "infra/docker/.env"))).toBe(false);
  });
  it("does not offer hosted steps under Local queries", async () => {
    expect((await runCli(["init", dir, "--map", "local", "--search", "hosted"])).code).toBe(1);
    expect(existsSync(join(dir, "infra/docker/.env"))).toBe(false);
  });
  it("previews hosted recipients without any network requests or instance changes", async () => {
    const unexpected = vi.fn();
    vi.stubGlobal("fetch", unexpected);
    const args = ["init", dir, "--map", "openfreemap", "--search", "hosted", "--routing", "hosted"];
    expect((await runCli([...args, "--dry-run"])).code).toBe(0);
    expect(existsSync(join(dir, "infra"))).toBe(false);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("api.overpass.ch"));
    expect((await runCli(args)).code).toBe(0);
    const env = parseEnv(readFileSync(join(dir, "infra/docker/.env"), "utf8"));
    expect(env).toMatchObject({
      INTEGRATION_GEOCODING_PROVIDER_ORDER: "geocoding-photon",
      INTEGRATION_GEOCODING_PHOTON_OVERPASS_CH_MODE: "primary",
      INTEGRATION_ROUTING_PROVIDER_ORDER: "routing-valhalla",
      INTEGRATION_ROUTING_VALHALLA_OVERPASS_CH_MODE: "primary",
      NOTABLE_PLACES_REFRESH_CRON: "0 2 1 * *",
    });
    expect(Object.keys(env).filter((key) => /OVERPASS_CH_KEY$/.test(key))).toEqual([]);
    for (const page of ["Photon Geocoding", "Valhalla Routing"])
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining(`Admin → Integrations → ${page}, save`),
      );
    expect(unexpected).not.toHaveBeenCalled();
  });

  const ALL = RECOMMENDED_ONLINE_SERVICES.flatMap(({ entries }) => entries).join(",");

  it.each([
    [["--online", "recommended"], ALL],
    [["--online", "none"], undefined],
    [["--map", "openfreemap"], undefined],
  ])("init %j switches on these online services: %s", async (flags, expected) => {
    expect((await runCli(["init", dir, ...flags])).code).toBe(0);
    const env = parseEnv(readFileSync(join(dir, "infra/docker/.env"), "utf8"));
    expect(env.OPENMAPX_ONLINE_INTEGRATIONS).toBe(expected);
  });

  it.each([
    ["--online", "everything"],
    ["--map", "local", "--online", "recommended"],
  ])("refuses %s %s %s %s before writing anything", async (...flags) => {
    expect((await runCli(["init", dir, ...flags.filter(Boolean)])).code).toBe(1);
    expect(existsSync(join(dir, "infra/docker/.env"))).toBe(false);
  });

  const first = RECOMMENDED_ONLINE_SERVICES[0];
  const one = ["choose", "", ...RECOMMENDED_ONLINE_SERVICES.slice(1).map(() => "n")];
  it.each([
    ["yes", "", [""], "no", null, null],
    ["no", "", [""], "yes", "0 2 1 * *", ALL],
    ["no", "no", ["none"], "yes", "off", undefined],
    ["no", "no", one, "yes", "off", first?.entries.join(",")],
  ])(
    "guided answers (%s, %s, %j, %s) never fetch an unapproved index and schedule famous places as %s",
    async (download, famous, online, create, cron, switchedOn) => {
      const transfers = registryFixture({ nl: shard("nl"), world: shard("world") });
      vi.spyOn(disk, "availableBytes").mockReturnValue(10 * 1024 ** 3);
      const tty = [process.stdin, process.stdout].map((stream) => ({
        stream,
        prop: Object.getOwnPropertyDescriptor(stream, "isTTY"),
      }));
      const answers = ["openfreemap", "NL", "later", famous, ...online, download, create];
      prompts.mockImplementation(async () => answers.shift());
      try {
        for (const { stream } of tty)
          Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
        expect((await runCli(["init", dir, "--guided"])).code).toBe(0);
      } finally {
        for (const { stream, prop } of tty) {
          if (prop) Object.defineProperty(stream, "isTTY", prop);
          else Reflect.deleteProperty(stream, "isTTY");
        }
      }
      expect(answers).toEqual([]);
      expect(transfers).toEqual([]);
      // Hosted search may be chosen beside it, so only this download can be vouched for.
      const question = prompts.mock.calls
        .map(([text]) => String(text))
        .find((t) => /Famous/.test(t));
      expect(question).toContain("No searches are sent there");
      const file = join(dir, "infra/docker/.env");
      expect(existsSync(file)).toBe(cron !== null);
      if (cron === null) return;
      const env = parseEnv(readFileSync(file, "utf8"));
      expect(env.NOTABLE_PLACES_REFRESH_CRON).toBe(cron);
      expect(env.OPENMAPX_ONLINE_INTEGRATIONS).toBe(switchedOn);
    },
  );

  it("uses the reviewed catalogue once and selects Tachyon only after both indexes arrive", async () => {
    const transfers = registryFixture({ de: shard("de"), nl: shard("nl"), world: shard("world") });
    const network = vi.spyOn(globalThis, "fetch");
    vi.spyOn(disk, "availableBytes").mockReturnValue(10 * 1024 ** 3);
    const args = [
      "init",
      dir,
      "--search",
      "nl",
      "--download-tachyon",
      "--routing",
      "local",
      "--region",
      "europe/netherlands",
    ];
    expect((await runCli([...args, "--dry-run"])).code).toBe(0);
    expect(transfers).toEqual([]);
    expect(existsSync(join(dir, "infra"))).toBe(false);
    network.mockClear();
    expect(await runCli(args)).toEqual({ code: 0, stderr: "" });
    const infra = join(dir, "infra/docker");
    expect(
      network.mock.calls.filter(([url]) => String(url).endsWith("manifests/v4-index")),
    ).toHaveLength(1);
    expect(transfers).toEqual([shard("nl"), shard("world")]);
    expect(services.readServiceSelectionFile(infra)).toContain("tachyon");
    const env = parseEnv(readFileSync(join(infra, ".env"), "utf8"));
    expect(env.OPENMAPX_REGION).toBe("europe/netherlands");
    expect(loadConfiguredResourceAuthority(env)).toMatchObject({
      countries: new Set(),
      regions: new Set(["europe/netherlands"]),
    });
    expect(generations(dir).filter((name) => name.startsWith("cfg1_"))).toEqual([]);
  });

  it.each(["de", "world"])(
    "explains an unrecognized source in %s without suggesting the same download",
    async (code) => {
      const files = {
        de: shard("de"),
        world: shard("world"),
        [code]: shard(code, 4, ["unreviewed publisher"]),
      };
      registryFixture(files);
      vi.spyOn(disk, "availableBytes").mockReturnValue(10 * 1024 ** 3);
      const result = await runCli([
        "init",
        dir,
        "--map",
        "openfreemap",
        "--search",
        "de",
        "--download-tachyon",
      ]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`Unrecognized Tachyon sources for ${code}.idx`);
      expect(result.stderr).toContain(
        "https://docs.openmapx.org/guides/geocoders/#prepare-a-country-index",
      );
      expect(result.stderr).not.toContain("unreviewed publisher");
      expect(result.stderr).not.toContain("download de world");
      const infra = join(dir, "infra/docker");
      expect(parseEnv(readFileSync(join(infra, ".env"), "utf8")).BASEMAP_PROVIDER).toBe(
        "openfreemap",
      );
      expect(services.readServiceSelectionFile(infra)).toBeNull();
      expect(readdirSync(join(infra, "data/tachyon"))).toEqual([]);
    },
  );

  it("retains the map on failed download, leaving no selected or partial search service", async () => {
    registryFixture({ nl: shard("nl"), world: shard("world") }, "world");
    vi.spyOn(disk, "availableBytes").mockReturnValue(10 * 1024 ** 3);
    const result = await runCli([
      "init",
      dir,
      "--map",
      "openfreemap",
      "--search",
      "nl",
      "--download-tachyon",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("download nl world");
    const infra = join(dir, "infra/docker");
    expect(parseEnv(readFileSync(join(infra, ".env"), "utf8")).BASEMAP_PROVIDER).toBe(
      "openfreemap",
    );
    expect(services.readServiceSelectionFile(infra)).toBeNull();
    expect(readdirSync(join(infra, "data/tachyon"))).toEqual([]);
  });

  it("does not widen existing host permissions or read a catalogue before checking them", async () => {
    vi.stubEnv("OPENMAPX_ALLOWED_REGIONS", "europe/austria");
    vi.stubEnv("OPENMAPX_ALLOWED_COUNTRIES", "AT");
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    const result = await runCli([
      "init",
      dir,
      "--search",
      "nl",
      "--routing",
      "local",
      "--region",
      "europe/netherlands",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("OPENMAPX_ALLOWED_REGIONS");
    expect(network).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "infra"))).toBe(false);
    process.exitCode = undefined;
    expect(
      (await runCli(["init", dir, "--routing", "local", "--region", "europe/austria"])).code,
    ).toBe(0);
    expect(parseEnv(readFileSync(join(dir, "infra/docker/.env"), "utf8"))).toMatchObject({
      OPENMAPX_ALLOWED_REGIONS: "europe/austria",
      OPENMAPX_ALLOWED_COUNTRIES: "AT",
    });
  });
  it("refuses existing data even without an environment file", async () => {
    mkdirSync(join(dir, "infra/docker/data/tachyon"), { recursive: true });
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    expect((await runCli(["init", dir, "--search", "nl", "--download-tachyon"])).code).toBe(1);
    expect(network).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "infra/docker/.env"))).toBe(false);
  });
  // Frozen once released: the layout below infra/docker is what every later release reads.
  it("creates the layout and .env from the embedded example with the instance directory", async () => {
    expect(await runCli(["init", dir])).toEqual({ code: 0, stderr: "" });
    for (const name of LAYOUT)
      expect(statSync(join(dir, "infra/docker", name)).isDirectory()).toBe(true);
    for (const name of [
      "state",
      "state/host",
      "state/api",
      "state/api/erasure",
      "state/api/runtime",
    ])
      expect(statSync(join(dir, "infra/docker", name)).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "infra/docker/secrets")).mode & 0o777).toBe(0o700);
    const env = readFileSync(join(dir, "infra/docker/.env"), "utf8");
    expect(env).toMatch(new RegExp(`^OPENMAPX_HOST_DIR=${dir}$`, "m"));
    expect(statSync(join(dir, "infra/docker/.env")).mode & 0o777).toBe(0o600);
    const owner = statSync(dir);
    expect(env).toMatch(new RegExp(`^UID=${owner.uid}$`, "m"));
    expect(env).toMatch(new RegExp(`^GID=${owner.gid}$`, "m"));
    // Everything else is the example's text.
    expect(
      env
        .replace(`OPENMAPX_HOST_DIR=${dir}\n`, "OPENMAPX_HOST_DIR=\n")
        .replace(`\nUID=${owner.uid}\n`, "\n# UID=\n")
        .replace(`\nGID=${owner.gid}\n`, "\n# GID=\n"),
    ).toBe(EXAMPLE);
    expect(generations(dir)).toEqual([]);
  });

  it("refuses a linked API state directory before writing into it", async () => {
    const state = join(dir, "infra/docker/state");
    mkdirSync(state, { recursive: true });
    symlinkSync(base, join(state, "api"));
    expect((await runCli(["init", dir])).code).toBe(1);
    expect(existsSync(join(base, "erasure"))).toBe(false);
  });

  it("records the canonical directory when it is named through a symlink", async () => {
    const link = join(base, "srv/link");
    symlinkSync(dir, link);
    expect((await runCli(["init", link])).code).toBe(0);
    expect(readFileSync(join(dir, "infra/docker/.env"), "utf8")).toMatch(
      new RegExp(`^OPENMAPX_HOST_DIR=${dir}$`, "m"),
    );
  });

  it.each([
    ["a space before #", "srv/open #x"],
    ["$", "srv/open$x"],
    ["a newline", "srv/open\nx"],
    ['"', 'srv/open"x'],
    ["'", "srv/open'x"],
    ["\\", "srv/open\\x"],
    [":", "srv/open:x"],
  ])(
    "refuses an instance directory with %s, which .env cannot hold, writing nothing",
    async (_name, path) => {
      const odd = join(base, path);
      mkdirSync(odd, { recursive: true });
      const result = await runCli(["init", odd]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("cannot hold");
      expect(existsSync(join(odd, "infra"))).toBe(false);
    },
  );

  it("creates the layout without .env with --no-env", async () => {
    expect((await runCli(["init", dir, "--no-env"])).code).toBe(0);
    for (const name of LAYOUT) expect(existsSync(join(dir, "infra/docker", name))).toBe(true);
    expect(existsSync(join(dir, "infra/docker/.env"))).toBe(false);
  });

  it.each([true, false])(
    "keeps new recovery paths writable only by the owner under umask 002 (env=%s)",
    (env) => {
      const previous = process.umask(0o002);
      try {
        initInstance(dir, { env });
      } finally {
        process.umask(previous);
      }
      for (const path of ["infra", "infra/docker", "infra/docker/data", "infra/docker/backups"])
        expect(statSync(join(dir, path)).mode & 0o022, path).toBe(0);
    },
  );

  it("keeps an existing layout and the operator's .env with --no-env", async () => {
    touch(join(dir, "infra/docker/.env"));
    mkdirSync(join(dir, "infra/docker/data/osm"), { recursive: true });
    expect((await runCli(["init", dir, "--no-env"])).code).toBe(0);
    expect(readFileSync(join(dir, "infra/docker/.env"), "utf8")).toBe("DOMAIN=kept.example\n");
    expect(existsSync(join(dir, "infra/docker/data/osm"))).toBe(true);
  });

  it("refuses an existing .env and renders nothing", async () => {
    touch(join(dir, "infra/docker/.env"));
    const result = await runCli(["init", dir]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("already exists");
    expect(readFileSync(join(dir, "infra/docker/.env"), "utf8")).toBe("DOMAIN=kept.example\n");
    expect(existsSync(join(dir, "infra/docker/state"))).toBe(false);
    expect(generations(dir)).toEqual([]);
  });

  it("refuses a directory that does not exist", async () => {
    const result = await runCli(["init", join(base, "missing")]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("does not exist");
    expect(existsSync(join(base, "missing"))).toBe(false);
  });

  it("refuses a directory root owns, writing nothing", () => {
    expect(() => initInstance(dir, { env: true, owner: () => ({ uid: 0, gid: 0 }) })).toThrow(
      /owned by root/,
    );
    expect(() => initInstance(dir, { env: false, owner: () => ({ uid: 0, gid: 0 }) })).toThrow(
      /owned by root/,
    );
    expect(existsSync(join(dir, "infra"))).toBe(false);
  });

  it("refuses to run as another user than the directory's owner", () => {
    const uid = process.geteuid?.();
    if (uid === undefined || uid === 0) return;
    expect(() =>
      initInstance(dir, { env: true, owner: () => ({ uid: uid + 1, gid: uid + 1 }) }),
    ).toThrow(new RegExp(`Run openmapx init as uid ${uid + 1}`));
    expect(existsSync(join(dir, "infra"))).toBe(false);
  });

  describe("under the launcher", () => {
    beforeEach(() => {
      vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
      vi.stubEnv("OPENMAPX_ROOT_DIR", dir);
    });

    it("initializes the instance named relative to the working directory", async () => {
      vi.stubEnv("INIT_CWD", dir);
      expect((await runCli(["init", "."])).code).toBe(0);
      expect(readFileSync(join(dir, "infra/docker/.env"), "utf8")).toMatch(
        new RegExp(`^OPENMAPX_HOST_DIR=${dir}$`, "m"),
      );
    });

    it("initializes the instance the launcher names when the argument is an absolute symlink it does not mount", async () => {
      const link = join(base, "opt/omx");
      mkdirSync(join(base, "opt"));
      symlinkSync(dir, link);
      vi.stubEnv("INIT_CWD", join(base, "home/op"));
      expect((await runCli(["init", link])).code).toBe(0);
      expect(readFileSync(join(dir, "infra/docker/.env"), "utf8")).toMatch(
        new RegExp(`^OPENMAPX_HOST_DIR=${dir}$`, "m"),
      );
    });

    it("records the launcher's canonical instance for a relative symlink below the working directory", async () => {
      const cwd = join(base, "home/op");
      mkdirSync(cwd, { recursive: true });
      symlinkSync("../../srv/openmapx", join(cwd, "link"));
      vi.stubEnv("INIT_CWD", cwd);
      expect((await runCli(["init", "link"])).code).toBe(0);
      expect(readFileSync(join(dir, "infra/docker/.env"), "utf8")).toMatch(
        new RegExp(`^OPENMAPX_HOST_DIR=${dir}$`, "m"),
      );
    });

    it("refuses a mounted argument that is another directory than the launcher's instance", async () => {
      const cwd = join(base, "home/op");
      mkdirSync(join(cwd, "other"), { recursive: true });
      vi.stubEnv("INIT_CWD", cwd);
      const result = await runCli(["init", "other"]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        `openmapx init names ${join(cwd, "other")}, but the launcher runs in ${dir}.`,
      );
      expect(existsSync(join(dir, "infra"))).toBe(false);
      expect(existsSync(join(cwd, "other/infra"))).toBe(false);
    });
  });
});

describe("initDirectory", () => {
  it("resolves the argument to its real path outside the launcher", () => {
    const cwd = join(base, "home/op");
    mkdirSync(cwd, { recursive: true });
    symlinkSync("../../srv/openmapx", join(cwd, "rel"));
    symlinkSync(dir, join(base, "abs"));
    vi.stubEnv("INIT_CWD", cwd);
    expect(initDirectory("rel")).toBe(dir);
    expect(initDirectory(join(base, "abs"))).toBe(dir);
    expect(initDirectory(dir)).toBe(dir);
    expect(() => initDirectory("missing")).toThrow(
      `The directory ${join(cwd, "missing")} does not exist.`,
    );
  });

  it("takes the launcher's instance, checking a mounted argument against it", () => {
    const cwd = join(base, "home/op");
    mkdirSync(cwd, { recursive: true });
    symlinkSync("../../srv/openmapx", join(cwd, "rel"));
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
    vi.stubEnv("OPENMAPX_ROOT_DIR", dir);
    vi.stubEnv("INIT_CWD", cwd);
    expect(initDirectory("rel")).toBe(dir);
    expect(initDirectory(dir)).toBe(dir);
    // Not mounted: the launcher has already matched it with the instance.
    expect(initDirectory("/srv/omx")).toBe(dir);
    expect(() => initDirectory(".")).toThrow(
      `openmapx init names ${cwd}, but the launcher runs in ${dir}.`,
    );
  });
});

describe("resolveInvocationPath", () => {
  it("refuses a path outside the mounted directories under the launcher", () => {
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
    vi.stubEnv("INIT_CWD", "/home/op");
    vi.stubEnv("OPENMAPX_ROOT_DIR", "/srv/openmapx");
    expect(() => resolveInvocationPath("/etc/passwd")).toThrow(
      "/etc/passwd is outside the instance directory and the current directory, which the launcher mounts.",
    );
    expect(() => resolveInvocationPath("../other/x.tar.gz")).toThrow(
      "/home/other/x.tar.gz is outside the instance directory",
    );
    expect(() => resolveInvocationPath("/srv/openmapx-old/x")).toThrow(/outside/);
    expect(resolveInvocationPath("x.tar.gz")).toBe("/home/op/x.tar.gz");
    expect(resolveInvocationPath("/srv/openmapx/infra/docker/backups/a")).toBe(
      "/srv/openmapx/infra/docker/backups/a",
    );
    expect(resolveInvocationPath("/srv/openmapx")).toBe("/srv/openmapx");
    // Resolution alone keeps the working-directory rule and leaves the mount check to the caller.
    expect(invocationPath("/etc/passwd")).toBe("/etc/passwd");
  });

  it("accepts only paths in the instance when the working directory is not passed", () => {
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
    vi.stubEnv("INIT_CWD", undefined);
    vi.stubEnv("OPENMAPX_ROOT_DIR", "/srv/openmapx");
    expect(resolveInvocationPath("/srv/openmapx/a")).toBe("/srv/openmapx/a");
    expect(() => resolveInvocationPath("/home/op/a")).toThrow(/outside/);
    expect(() => resolveInvocationPath("a")).toThrow(
      /not reachable inside the launcher's container/,
    );
  });

  it("resolves any path outside the launcher", () => {
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", undefined);
    vi.stubEnv("INIT_CWD", "/home/op");
    expect(resolveInvocationPath("/etc/passwd")).toBe("/etc/passwd");
    expect(resolveInvocationPath("x")).toBe("/home/op/x");
  });
});
