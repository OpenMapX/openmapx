import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pack as packTar } from "tar-stream";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as journalModule from "../../erasure-journal";
import { appendErasureRequest, initializeErasureJournal } from "../../erasure-journal";
import {
  commitConfigurationGeneration,
  currentConfigurationGeneration,
} from "../configuration-generation";
import { serviceSelectionPath, writeServiceSelectionFile } from "../deployment";
import {
  type ExtensionRecord,
  readExtensionRecord,
  readExtensionValues,
  restoreExtensionValues,
  stableExtensionRecords,
  writeExtensionRecord,
  writeExtensionValues,
} from "../extension-records";
import { restoreExtensionState, writeExtensionState } from "../extension-state-archive";
import { ensureInstanceId, readInstanceId } from "../instance-id";
import {
  checkRecoveryKitSources,
  parseRecoveryKitConfiguration,
  RECOVERY_KIT_CONFIGURATION_PATH,
  RECOVERY_KIT_OPTIONAL_PATHS,
  RECOVERY_KIT_PATHS,
  readKeyFile,
  readRecoveryKit,
  writeRecoveryKit,
} from "../recovery-kit";
import { checkRestoredOverrideGeneration } from "../recovery-kit-services";
import type { LoadedService } from "../types";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync), readSync: vi.fn(actual.readSync) };
});

vi.mock("../../erasure-journal", async (original) => {
  const actual = await original<typeof import("../../erasure-journal")>();
  return { ...actual, readErasureJournalBytes: vi.fn(actual.readErasureJournalBytes) };
});

// Frozen once released: every later release must read this kit. Never edit
// the fixture; a new kit file is added as an optional path instead.
const PINNED_FIXTURE_DIGESTS = {
  "recovery-kit-v1.json": "72a550a850b542650a90933200838d9fcb83fd099f72facba7f185fe1fff726d",
} as const;

interface FixtureEntry {
  path: string;
  mode: number;
  base64: string;
}

const rawFixture = (name: keyof typeof PINNED_FIXTURE_DIGESTS) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const fixture = (name: keyof typeof PINNED_FIXTURE_DIGESTS): FixtureEntry[] =>
  JSON.parse(rawFixture(name).toString("utf8"));
const fixturePaths = (name: keyof typeof PINNED_FIXTURE_DIGESTS) =>
  fixture(name).map((entry) => entry.path);

const KEYS = {
  secrets: Buffer.alloc(32, 7).toString("base64url"),
  journal: Buffer.alloc(32, 9).toString("base64url"),
  offline: Buffer.alloc(32, 11).toString("base64url"),
};

let actualReadJournalBytes: typeof journalModule.readErasureJournalBytes;
let actualReadSync: typeof readSync;
let tmp: string;
beforeAll(async () => {
  actualReadJournalBytes = (
    await vi.importActual<typeof import("../../erasure-journal")>("../../erasure-journal")
  ).readErasureJournalBytes;
  actualReadSync = (await vi.importActual<typeof import("node:fs")>("node:fs")).readSync;
});
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-recovery-kit-"));
});
afterEach(() => {
  vi.mocked(journalModule.readErasureJournalBytes).mockImplementation(actualReadJournalBytes);
  rmSync(tmp, { recursive: true, force: true });
});

type TarEntry =
  | { path: string; mode: number; bytes: Buffer }
  | { path: string; mode: number; link: string }
  | { path: string; mode: number; directory: true };

class TarBuilder {
  entries: TarEntry[];
  constructor(entries: TarEntry[]) {
    this.entries = entries;
  }
  drop(path: string) {
    this.entries = this.entries.filter((entry) => entry.path !== path);
    return this;
  }
  replace(path: string, contents: string | Buffer) {
    this.entries = this.entries.map((entry) =>
      entry.path === path ? { path, mode: entry.mode, bytes: Buffer.from(contents) } : entry,
    );
    return this;
  }
  add(path: string, contents: string | Buffer, mode = 0o600) {
    this.entries.push({ path, mode, bytes: Buffer.from(contents) });
    return this;
  }
  link(path: string, target: string) {
    this.drop(path);
    this.entries.push({ path, mode: 0o777, link: target });
    return this;
  }
  directory(path: string) {
    this.entries.push({ path, mode: 0o700, directory: true });
    return this;
  }
  async write(file: string): Promise<string> {
    const tar = packTar();
    const chunks: Buffer[] = [];
    const collected = (async () => {
      for await (const chunk of tar) chunks.push(chunk as Buffer);
    })();
    for (const entry of this.entries) {
      await new Promise<void>((resolve, reject) => {
        const done = (error?: Error | null) => (error ? reject(error) : resolve());
        if ("link" in entry) {
          tar.entry(
            { name: entry.path, mode: entry.mode, type: "symlink", linkname: entry.link },
            done,
          );
        } else if ("directory" in entry) {
          tar.entry({ name: entry.path, mode: entry.mode, type: "directory" }, done);
        } else {
          tar.entry(
            { name: entry.path, mode: entry.mode, type: "file", size: entry.bytes.length },
            entry.bytes,
            done,
          );
        }
      });
    }
    tar.finalize();
    await collected;
    writeFileSync(file, Buffer.concat(chunks), { mode: 0o600 });
    return file;
  }
}

const fixtureBuilder = (name: keyof typeof PINNED_FIXTURE_DIGESTS) =>
  new TarBuilder(
    fixture(name).map((entry) => ({
      path: entry.path,
      mode: entry.mode,
      bytes: Buffer.from(entry.base64, "base64"),
    })),
  );

async function kitFromFixture(
  name: keyof typeof PINNED_FIXTURE_DIGESTS,
  change: { add?: Record<string, string>; platform?: Record<string, unknown> } = {},
): Promise<string> {
  const builder = fixtureBuilder(name);
  for (const [path, contents] of Object.entries(change.add ?? {})) builder.add(path, contents);
  if (change.platform) builder.replace("platform.json", JSON.stringify(change.platform));
  return builder.write(join(tmp, `kit-${randomUUID()}.tar`));
}

async function buildKit(change: (kit: TarBuilder) => unknown): Promise<string> {
  const builder = fixtureBuilder("recovery-kit-v1.json");
  change(builder);
  return builder.write(join(tmp, `kit-${randomUUID()}.tar`));
}

/** A journal valid under a key other than the fixture's. */
function journalForOtherKey(): Buffer {
  const directory = join(tmp, `other-${randomUUID()}`);
  mkdirSync(directory, { mode: 0o700 });
  const path = join(directory, "journal.jsonl");
  initializeErasureJournal(path, Buffer.alloc(32, 3));
  return readFileSync(path);
}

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

/** An instance directory holding everything the kit reads, as the render leaves it. */
async function infraWithKeysJournalAndGeneration(
  options: { platform?: Record<string, unknown> } = {},
): Promise<string> {
  const infra = join(tmp, "infra", "docker");
  mkdirSync(join(infra, "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(join(infra, ".env"), "DOMAIN=maps.example.test\n", { mode: 0o600 });
  for (const [file, value] of [
    ["secrets-key", KEYS.secrets],
    ["erasure-journal-key", KEYS.journal],
    ["offline-package-principal-key", KEYS.offline],
  ] as const) {
    writeFileSync(join(infra, "secrets", file), value, { mode: 0o444 });
    chmodSync(join(infra, "secrets", file), 0o444);
  }
  mkdirSync(join(infra, "data"), { recursive: true, mode: 0o755 });
  mkdirSync(join(infra, "state", "api", "erasure"), { recursive: true, mode: 0o700 });
  chmodSync(join(infra, "state", "api", "erasure"), 0o700);
  initializeErasureJournal(
    join(infra, "state", "api", "erasure", "journal.jsonl"),
    Buffer.from(KEYS.journal, "base64url"),
    new Date("2026-12-01T00:00:00.000Z"),
  );
  if (options.platform) {
    await commitConfigurationGeneration({
      infraDir: infra,
      services: [service("alpha")],
      input: {
        domain: "maps.example.test",
        selectedRoots: ["alpha"],
        serviceConfigs: [],
        serviceSecrets: [],
        platform: options.platform,
      } as never,
    });
  }
  return infra;
}

const journalPath = (infra: string) => join(infra, "state", "api", "erasure", "journal.jsonl");

/** The next `times` journal reads see the file change during the read. */
function journalChangesDuringRead(times: number) {
  let remaining = times;
  vi.mocked(journalModule.readErasureJournalBytes).mockImplementation((path: string) => {
    if (remaining > 0) {
      remaining -= 1;
      throw new journalModule.JournalChangedError("Erasure journal journal changed");
    }
    return actualReadJournalBytes(path);
  });
}

describe("recovering applied service overrides", () => {
  const name = "service-overrides.json";
  const gate = "traefik/config/dynamic/auth.yml";
  const proxy = "traefik/config/traefik.yml";
  const mounted = "alpha/config/access.conf";
  const secret = "PRIVATE_AUTH_RULE";
  async function rendered(writable = false) {
    const infra = await infraWithKeysJournalAndGeneration();
    const root = join(infra, "overrides/services");
    function put(path: string, value: string) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, value, { mode: 0o600 });
    }
    const traefik = { ...service("traefik"), directory: join(tmp, "services/traefik") };
    const alpha = { ...service("alpha"), directory: join(tmp, "services/alpha") };
    alpha.manifest.bindMounts = [
      { source: "config/access.conf", target: "/etc/access.conf", readOnly: true },
    ];
    if (writable) {
      alpha.manifest.bindMounts.push({
        source: "config/seed.json",
        target: "/app/seed.json",
        readOnly: false,
        writableCopy: "@infra:data/alpha/working.json",
      });
      put(join(tmp, "services/alpha/config/seed.json"), "default seed");
      put(join(root, "alpha/config/seed.json"), "operator seed");
    }
    put(join(tmp, "services", mounted), "default");
    put(join(tmp, "services", proxy), "static");
    put(join(traefik.directory, "config/dynamic/middlewares.yml"), "defaults");
    put(join(root, mounted), "policy");
    put(join(root, proxy), "protected");
    put(join(root, gate), secret);
    put(join(root, "traefik/config/dynamic/generated-routes.yml"), "never restore this");
    put(join(root, "alpha/unknown.txt"), "ignored");
    const render = () =>
      commitConfigurationGeneration({
        infraDir: infra,
        services: [traefik, alpha],
        input: {
          domain: "maps.example.test",
          selectedRoots: ["alpha", "traefik"],
          serviceConfigs: [],
          serviceSecrets: [],
        },
      });
    await render();
    const live = join(infra, "state/host/traefik/dynamic");
    return { infra, root, live, render, put };
  }

  it("writes only the operator files the active generation used and retains a stale base warning", async () => {
    const { infra, render, put } = await rendered();
    put(join(tmp, "services", mounted), "new default");
    await render();
    checkRecoveryKitSources(infra);
    const file = join(tmp, "kit.tar");
    await writeRecoveryKit(infra, file);
    const kit = await readRecoveryKit(file);
    expect(kit.entries.get(name)?.mode).toBe(0o600);
    expect(kit.serviceOverrides.map((o) => [o.key, o.bytes.toString()])).toEqual([
      [mounted, "policy"],
      [gate, secret],
      [proxy, "protected"],
    ]);
    const override = kit.serviceOverrides[0];
    expect(override?.base).toBe(createHash("sha256").update("default").digest("hex"));
    expect(override?.release).toBe(createHash("sha256").update("new default").digest("hex"));
    expect(kit.unknownPaths).toEqual([]);
  });

  it("keeps the writable seed and never archives the service's working copy", async () => {
    const { infra } = await rendered(true);
    const working = join(infra, "data/alpha/working.json");
    expect(readFileSync(working, "utf8")).toBe("operator seed");
    writeFileSync(working, "container edit");
    const file = join(tmp, "seed.tar");
    await writeRecoveryKit(infra, file);
    const kit = await readRecoveryKit(file);
    expect(
      kit.serviceOverrides.find((o) => o.key === "alpha/config/seed.json")?.bytes.toString(),
    ).toBe("operator seed");
    rmSync(join(infra, "state/host/writable-copies.json"));
    expect(() => checkRecoveryKitSources(infra)).toThrow(/Cannot back up service overrides/);
  });

  it("refuses a linked parent of the live proxy directory", async () => {
    const { infra, live } = await rendered();
    const displaced = join(tmp, "displaced");
    renameSync(dirname(live), displaced);
    symlinkSync(displaced, dirname(live));
    expect(() => checkRecoveryKitSources(infra)).toThrow(/Cannot back up service overrides/);
  });

  const entry = {
    key: gate,
    base: null,
    release: null,
    bytes: Buffer.from(secret).toString("base64"),
  };
  it.each([
    { problem: "public mode", files: [entry], mode: 0o644 },
    { problem: "duplicate", files: [entry, entry] },
    { problem: "noncanonical bytes", files: [{ ...entry, bytes: `${entry.bytes}!` }] },
    {
      problem: "generated route",
      files: [{ ...entry, key: "traefik/config/dynamic/generated-routes.yml" }],
    },
    {
      problem: "oversized",
      files: [{ ...entry, bytes: Buffer.alloc(1024 * 1024 + 1).toString("base64") }],
    },
    {
      problem: "too many",
      files: Array.from({ length: 257 }, (_, i) => ({ ...entry, key: gate + i })),
    },
    {
      problem: "no space for an atomic write",
      files: [{ ...entry, key: `traefik/config/dynamic/${"a".repeat(230)}.yml` }],
    },
  ])("rejects a malformed service override archive ($problem)", async ({ files, mode }) => {
    const file = await buildKit((k) => k.add(name, JSON.stringify({ version: 1, files }), mode));
    await expect(readRecoveryKit(file)).rejects.toThrow(
      new Error("The recovery kit's service-overrides.json is invalid"),
    );
  });

  it.each([
    "removed",
    "pending",
    "added",
    "linked",
    "live",
    "extra",
    "nested",
    "uppercase",
    "linked routes",
    "deleted",
    "static",
  ])("stops before creating an incomplete kit for a %s override", async (problem) => {
    const { infra, root, live, put } = await rendered();
    checkRecoveryKitSources(infra);
    const generation = currentConfigurationGeneration(infra);
    checkRestoredOverrideGeneration(infra, generation);
    switch (problem) {
      case "removed":
        rmSync(join(root, mounted));
        break;
      case "pending":
        put(join(root, proxy), "different");
        break;
      case "added":
        put(join(root, "traefik/config/dynamic/new.toml"), secret);
        break;
      case "linked":
        linkSync(join(root, gate), join(tmp, "other"));
        break;
      case "live":
        put(join(live, "auth.yml"), "different");
        break;
      case "extra":
        put(join(live, "stray.yaml"), secret);
        break;
      case "nested":
        put(join(live, "custom/auth.yml"), secret);
        break;
      case "uppercase":
        put(join(live, "AUTH-EXTRA.YML"), secret);
        break;
      case "linked routes":
        rmSync(join(live, "generated-routes.yml"));
        symlinkSync(join(root, gate), join(live, "generated-routes.yml"));
        break;
      case "deleted":
        rmSync(join(live, "middlewares.yml"));
        break;
      case "static": {
        const path = join(infra, "state/host/configuration/current/traefik/traefik.yml");
        chmodSync(path, 0o600);
        put(path, "different");
      }
    }
    const file = join(tmp, "failed.tar");
    const error =
      "Cannot back up service overrides. Check file permissions and render the intended configuration before retrying.";
    expect(() => checkRecoveryKitSources(infra)).toThrow(new Error(error));
    expect(() => checkRestoredOverrideGeneration(infra, generation)).toThrow(
      /Cannot verify the restored service overrides/,
    );
    await expect(writeRecoveryKit(infra, file)).rejects.toThrow(new Error(error));
    expect(existsSync(file)).toBe(false);
  });

  it("refuses an override without an applied generation", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    mkdirSync(join(infra, "overrides/services/traefik/config/dynamic"), {
      recursive: true,
      mode: 0o700,
    });
    writeFileSync(join(infra, "overrides/services", gate), secret, { mode: 0o600 });
    expect(() => checkRecoveryKitSources(infra)).toThrow(/Cannot back up service overrides/);
  });
});

describe("the recovery kit", () => {
  it("keeps the committed fixture byte for byte", () => {
    for (const [name, digest] of Object.entries(PINNED_FIXTURE_DIGESTS)) {
      const bytes = rawFixture(name as keyof typeof PINNED_FIXTURE_DIGESTS);
      expect(createHash("sha256").update(bytes).digest("hex"), name).toBe(digest);
    }
  });

  it("reads the committed v1 kit that every later release must read", async () => {
    const kit = await readRecoveryKit(await kitFromFixture("recovery-kit-v1.json"));
    expect([...kit.entries.keys()].sort()).toEqual(fixturePaths("recovery-kit-v1.json").sort());
    expect(kit.unknownPaths).toEqual([]);
    expect(kit.platform.version).toBe(1);
    expect(kit.instanceId).toBe("5b0f2c3e-8a4d-4c1e-9f7a-2d6b8e1c4a90");
    expect(kit.journal).toEqual({ coverageStartedAt: "2026-12-01T00:00:00.000Z", requests: 1 });
    expect(kit.entries.get(RECOVERY_KIT_PATHS.secretsKey)?.mode).toBe(0o444);
    expect(kit.entries.get(RECOVERY_KIT_PATHS.env)?.mode).toBe(0o600);
    expect(JSON.parse(kit.entries.get("service-selection.json")?.bytes.toString() ?? "")).toEqual({
      selected: ["postgis", "traefik"],
    });
  });

  it("pins the kit's paths, the optional files and their order", () => {
    expect(fixturePaths("recovery-kit-v1.json")).toEqual([
      ...Object.values(RECOVERY_KIT_PATHS),
      ...RECOVERY_KIT_OPTIONAL_PATHS,
    ]);
    expect(Object.values(RECOVERY_KIT_PATHS)).toHaveLength(7);
    expect(RECOVERY_KIT_OPTIONAL_PATHS).toHaveLength(3);
  });

  it("reads a kit without a service selection, which means the release defaults", async () => {
    const kit = await readRecoveryKit(await buildKit((k) => k.drop("service-selection.json")));
    expect(kit.entries.has("service-selection.json")).toBe(false);
    expect(kit.unknownPaths).toEqual([]);
  });

  it("accepts a kit a later release extended and reports what it does not know", async () => {
    const kit = await readRecoveryKit(
      await kitFromFixture("recovery-kit-v1.json", {
        add: { "secrets/new-key": "x" },
        platform: { version: 1, futureField: { source: "database", value: 1 } },
      }),
    );
    expect(kit.unknownPaths).toEqual(["secrets/new-key"]);
    expect(kit.entries.has("secrets/new-key")).toBe(false);
    expect(kit.platform).toHaveProperty("futureField");
  });

  it("writes a kit that reads back with modes, platform, instance id and a bound journal", async () => {
    const infra = await infraWithKeysJournalAndGeneration({
      platform: { version: 1, defaultRegion: { source: "database", value: "europe/austria" } },
    });
    await appendErasureRequest(journalPath(infra), Buffer.from(KEYS.journal, "base64url"), "u1");
    const out = join(tmp, "recovery-kit.tar");
    const result = await writeRecoveryKit(infra, out);
    const kit = await readRecoveryKit(out);
    expect((kit.entries.get("secrets/secrets-key")?.mode ?? 0) & 0o777).toBe(0o444);
    expect(kit.entries.get(RECOVERY_KIT_PATHS.journal)?.mode).toBe(0o600);
    expect(kit.entries.get(RECOVERY_KIT_PATHS.instanceId)?.mode).toBe(0o644);
    expect(kit.platform.defaultRegion).toEqual({ source: "database", value: "europe/austria" });
    expect(kit.instanceId).toBe(readInstanceId(infra));
    expect(result.journal).toEqual(kit.journal);
    expect(result.journal).toEqual({ coverageStartedAt: "2026-12-01T00:00:00.000Z", requests: 1 });
    expect(kit.entries.get(RECOVERY_KIT_PATHS.env)?.bytes.toString()).toBe(
      "DOMAIN=maps.example.test\n",
    );
    expect(kit.unknownPaths).toEqual([]);
    expect(statSync(out).mode & 0o777).toBe(0o600);
  });

  it("keeps the fixed feed overlay privately and ignores paths and generated files beside it", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    const path = "data/overrides/feeds-overlay.json";
    const overlay = JSON.stringify({
      version: 1,
      sources: [],
      patches: [{ sourceId: "de:test", skip: true }],
      quarantine: [],
    });
    mkdirSync(join(infra, "data/overrides"), { mode: 0o700 });
    writeFileSync(join(infra, path), overlay, { mode: 0o644 });
    writeFileSync(join(infra, "data/overrides/other.json"), "not a feed");
    writeFileSync(join(infra, "data/timetable.bin"), "derived");
    const out = join(tmp, "kit.tar");
    await writeRecoveryKit(infra, out);
    const kit = await readRecoveryKit(out);
    expect(kit.entries.get(path)).toEqual({ path, mode: 0o600, bytes: Buffer.from(overlay) });
    expect(kit.unknownPaths).toEqual([]);
    expect(kit.entries.has("data/overrides/other.json")).toBe(false);
    expect(kit.entries.has("data/timetable.bin")).toBe(false);
  });

  it.each(["data", "data/overrides"])(
    "refuses a group-writable %s even when no feed overlay is present",
    async (path) => {
      const infra = await infraWithKeysJournalAndGeneration();
      const directory = join(infra, path);
      mkdirSync(directory, { recursive: true, mode: 0o755 });
      chmodSync(directory, 0o775);
      const error = "Cannot back up the local transit feed overlay";
      expect(() => checkRecoveryKitSources(infra)).toThrow(new Error(error));
      await expect(writeRecoveryKit(infra, join(tmp, "kit.tar"))).rejects.toThrow(new Error(error));
      expect(statSync(directory).mode & 0o777).toBe(0o775);
      expect(existsSync(join(tmp, "kit.tar"))).toBe(false);
    },
  );

  it.each(["symlink", "parent", "hard link", "oversize", "malformed"] as const)(
    "refuses a %s feed overlay at preflight and write without disclosing its contents",
    async (problem) => {
      const infra = await infraWithKeysJournalAndGeneration();
      const folder = join(infra, "data/overrides");
      const overlay = join(folder, "feeds-overlay.json");
      const external = join(tmp, "external");
      mkdirSync(external, { mode: 0o700 });
      const file = join(external, "feeds-overlay.json");
      writeFileSync(
        file,
        JSON.stringify({ version: 1, sources: [], patches: [], quarantine: [] }),
        { mode: 0o600 },
      );
      if (problem === "parent") symlinkSync(external, folder);
      else {
        mkdirSync(folder, { mode: 0o700 });
        if (problem === "symlink") symlinkSync(file, overlay);
        if (problem === "hard link") linkSync(file, overlay);
        if (problem === "oversize")
          writeFileSync(overlay, readFileSync(file, "utf8") + " ".repeat(4 * 1024 * 1024), {
            mode: 0o600,
          });
        if (problem === "malformed")
          writeFileSync(overlay, '{"version":"PRIVATE_VALUE"}', { mode: 0o600 });
      }
      const error = "Cannot back up the local transit feed overlay";
      expect(() => checkRecoveryKitSources(infra)).toThrow(new Error(error));
      await expect(writeRecoveryKit(infra, join(tmp, "kit.tar"))).rejects.toThrow(new Error(error));
      expect(existsSync(join(tmp, "kit.tar"))).toBe(false);
    },
  );

  it("never substitutes a seed or a different generation for an unreadable catalogue selection", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    mkdirSync(join(infra, "catalog-pins"), { mode: 0o700 });
    writeFileSync(join(infra, "catalog-pins/current.json"), '{"generationId":"PRIVATE_VALUE"}', {
      mode: 0o600,
    });
    const error = "Cannot back up the selected transit catalogues";
    expect(() => checkRecoveryKitSources(infra)).toThrow(new Error(error));
    await expect(writeRecoveryKit(infra, join(tmp, "kit.tar"))).rejects.toThrow(new Error(error));
  });

  it.each(["data/overrides/feeds-overlay.json", "catalog-pins.json"])(
    "rejects malformed %s in an imported kit without reporting the contents",
    async (path) => {
      const file = await buildKit((k) => k.add(path, '{"version":"PRIVATE_VALUE"}'));
      await expect(readRecoveryKit(file)).rejects.toThrow(
        new Error(`The recovery kit's ${path} is invalid`),
      );
    },
  );

  it("records the applied generation's settings and generated secrets, owner-only, for a fresh host's render", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    const ingest: LoadedService = {
      ...service("ingest"),
      manifest: {
        ...service("ingest").manifest,
        configSchema: {
          type: "object",
          required: ["SECRETS_KEY"],
          properties: {
            MODE: { type: "string" },
            SECRETS_KEY: { type: "string", "x-openmapx-secret": true },
          },
        },
      },
    };
    await commitConfigurationGeneration({
      infraDir: infra,
      services: [ingest],
      input: {
        domain: "maps.example.test",
        selectedRoots: ["ingest"],
        serviceConfigs: [{ serviceId: "ingest", values: { MODE: "saved" } }],
        serviceSecrets: [{ serviceId: "ingest", values: { SECRETS_KEY: "generated-value" } }],
        osmQueryPrimaryEngine: "overpass",
      },
    });
    const out = join(tmp, "recovery-kit.tar");
    await writeRecoveryKit(infra, out);
    const kit = await readRecoveryKit(out);
    const entry = kit.entries.get(RECOVERY_KIT_CONFIGURATION_PATH);
    expect(entry?.mode).toBe(0o600);
    expect(kit.unknownPaths).toEqual([]);
    expect(parseRecoveryKitConfiguration(entry?.bytes ?? Buffer.alloc(0))).toEqual({
      serviceConfigs: [{ serviceId: "ingest", values: { MODE: "saved" } }],
      serviceSecrets: [{ serviceId: "ingest", values: { SECRETS_KEY: "generated-value" } }],
      osmQueryPrimaryEngine: "overpass",
    });
  });

  it("refuses an applied configuration the kit cannot restore, naming only the failing field", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    const ingest = service("ingest");
    ingest.manifest.configSchema = {
      type: "object",
      properties: { SECRETS_KEY: { type: "string", "x-openmapx-secret": true } },
    };
    await commitConfigurationGeneration({
      infraDir: infra,
      services: [ingest],
      input: {
        domain: "maps.example.test",
        selectedRoots: ["ingest"],
        serviceConfigs: [],
        serviceSecrets: [
          { serviceId: "ingest", values: { SECRETS_KEY: "private-secret".repeat(6_000) } },
        ],
      },
    });
    let message = "";
    try {
      checkRecoveryKitSources(infra);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("The applied configuration generation cannot be recorded");
    expect(message).toContain("serviceSecrets.0.values.SECRETS_KEY");
    expect(message).toContain("re-apply the configuration");
    expect(message).not.toContain("private-secret");
    expect(message).not.toContain("is not valid in this release");
    const out = join(tmp, "refused-recovery-kit.tar");
    await expect(writeRecoveryKit(infra, out)).rejects.toThrow(new Error(message));
    expect(existsSync(out)).toBe(false);
  });

  it("reads a configuration a later release extended and refuses one it cannot use without naming a value", () => {
    const configuration = {
      version: 1,
      serviceConfigs: [],
      serviceSecrets: [{ serviceId: "ingest", values: { SECRETS_KEY: "generated-value" } }],
    };
    expect(
      parseRecoveryKitConfiguration(
        Buffer.from(JSON.stringify({ ...configuration, futureField: true })),
      ).serviceSecrets,
    ).toEqual(configuration.serviceSecrets);
    for (const bytes of [
      "{",
      JSON.stringify({ ...configuration, version: 2 }),
      JSON.stringify({ ...configuration, serviceSecrets: [{ serviceId: "ingest", values: 1 }] }),
      JSON.stringify({
        ...configuration,
        serviceSecrets: [{ serviceId: "Bad Id", values: { SECRETS_KEY: "generated-value" } }],
      }),
    ]) {
      expect(() => parseRecoveryKitConfiguration(Buffer.from(bytes))).toThrow(
        /^The recovery kit's configuration\.json is not valid in this release$/,
      );
    }
  });

  it("records version 1 alone without a generation, no selection without the file, and present optional files", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    mkdirSync(join(infra, "secrets", "transitous-api-keys"), { recursive: true });
    writeFileSync(join(infra, "secrets", "transitous-api-keys", "api-keys.json"), "{}\n", {
      mode: 0o600,
    });
    const out = join(tmp, "recovery-kit.tar");
    await writeRecoveryKit(infra, out);
    const kit = await readRecoveryKit(out);
    expect(kit.platform).toEqual({ version: 1 });
    expect(kit.entries.has("service-selection.json")).toBe(false);
    expect([...kit.entries.keys()]).toEqual([
      ...Object.values(RECOVERY_KIT_PATHS),
      "secrets/transitous-api-keys/api-keys.json",
    ]);
  });

  it("records the operator's service selection file as it is on the host", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    writeServiceSelectionFile(infra, ["traefik", "postgis"]);
    const out = join(tmp, "recovery-kit.tar");
    await writeRecoveryKit(infra, out);
    const kit = await readRecoveryKit(out);
    expect(kit.entries.get("service-selection.json")).toEqual({
      path: "service-selection.json",
      mode: 0o600,
      bytes: readFileSync(serviceSelectionPath(infra)),
    });
    expect([...kit.entries.keys()]).toEqual([
      ...Object.values(RECOVERY_KIT_PATHS),
      "service-selection.json",
    ]);
  });

  it.each([
    [0o644, 0o600],
    [0o600, 0o600],
    [0o400, 0o400],
  ])("records an .env of mode %o with mode %o", async (hostMode, kitMode) => {
    const infra = await infraWithKeysJournalAndGeneration();
    chmodSync(join(infra, ".env"), hostMode);
    const out = join(tmp, "recovery-kit.tar");
    await writeRecoveryKit(infra, out);
    expect((await readRecoveryKit(out)).entries.get(RECOVERY_KIT_PATHS.env)?.mode).toBe(kitMode);
  });

  it("checks every source but the journal before a backup stops anything", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    writeFileSync(journalPath(infra), "not a journal\n", { mode: 0o600 });
    vi.mocked(journalModule.readErasureJournalBytes).mockClear();
    expect(() => checkRecoveryKitSources(infra)).not.toThrow();
    expect(journalModule.readErasureJournalBytes).not.toHaveBeenCalled();

    mkdirSync(join(infra, "secrets", "transitous-feed-proxy.age"));
    expect(() => checkRecoveryKitSources(infra)).toThrow(
      "The file secrets/transitous-feed-proxy.age must be a regular file",
    );
    rmSync(join(infra, "secrets", "transitous-feed-proxy.age"), { recursive: true });

    rmSync(join(infra, ".env"));
    expect(() => checkRecoveryKitSources(infra)).toThrow(
      "The deployment environment infra/docker/.env cannot be read",
    );
  });

  it("refuses a malformed instance id and a non-canonical key in the check", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    mkdirSync(join(infra, "state"), { recursive: true, mode: 0o700 });
    writeFileSync(join(infra, "state", "instance-id"), "abc\n", { mode: 0o644 });
    expect(() => checkRecoveryKitSources(infra)).toThrow(
      "state/instance-id does not hold an instance id",
    );
    rmSync(join(infra, "state", "instance-id"));
    rmSync(join(infra, "secrets", "secrets-key"));
    writeFileSync(join(infra, "secrets", "secrets-key"), `${KEYS.secrets}\n`, { mode: 0o444 });
    expect(() => checkRecoveryKitSources(infra)).toThrow(
      "The key file secrets/secrets-key is not canonical base64url-encoded 32-byte data",
    );
  });

  it("refuses to write a kit whose key the render would refuse", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    rmSync(join(infra, "secrets", "offline-package-principal-key"));
    writeFileSync(join(infra, "secrets", "offline-package-principal-key"), `${KEYS.offline}\n`, {
      mode: 0o444,
    });
    await expect(writeRecoveryKit(infra, join(tmp, "kit.tar"))).rejects.toThrow(
      "is not canonical base64url-encoded 32-byte data",
    );
  });

  it("retries a journal that changed during the read and fails after three", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    journalChangesDuringRead(2);
    await expect(writeRecoveryKit(infra, join(tmp, "kit.tar"))).resolves.toBeDefined();
    journalChangesDuringRead(3);
    await expect(writeRecoveryKit(infra, join(tmp, "kit2.tar"))).rejects.toThrow(
      "The erasure journal kept changing while the backup was written; try again",
    );
  });

  it("does not take the journal lock, so a journal operation in progress does not fail it", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    // A journal operation holds the lock throughout the write.
    mkdirSync(`${journalPath(infra)}.lock`, { mode: 0o700 });
    await expect(writeRecoveryKit(infra, join(tmp, "kit.tar"))).resolves.toBeDefined();
  });

  it("reads the journal again when an erasure is appended during the read, and keeps it", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    const key = Buffer.from(KEYS.journal, "base64url");
    // The line an erasure appends, prepared on a copy of the journal.
    const copyDirectory = join(tmp, "copy");
    mkdirSync(copyDirectory, { mode: 0o700 });
    const copy = join(copyDirectory, "journal.jsonl");
    copyFileSync(journalPath(infra), copy);
    chmodSync(copy, 0o600);
    await appendErasureRequest(copy, key, randomUUID());
    const appended = readFileSync(copy).subarray(readFileSync(journalPath(infra)).length);

    let reads = 0;
    vi.mocked(journalModule.readErasureJournalBytes).mockImplementation((path: string) => {
      reads += 1;
      if (reads === 1) {
        // The append lands after the reader checked the file and before it read it.
        vi.mocked(readSync).mockImplementationOnce((...args: Parameters<typeof readSync>) => {
          appendFileSync(path, appended);
          return actualReadSync(...args);
        });
      }
      return actualReadJournalBytes(path);
    });
    const result = await writeRecoveryKit(infra, join(tmp, "kit.tar"));
    expect(reads).toBe(2);
    expect(result.journal.requests).toBe(1);
    expect((await readRecoveryKit(join(tmp, "kit.tar"))).journal.requests).toBe(1);
  });

  it.each([
    ["a missing secrets key", (k: TarBuilder) => k.drop("secrets/secrets-key"), "has no"],
    [
      "a key with a trailing newline",
      (k: TarBuilder) => k.replace("secrets/secrets-key", `${"A".repeat(43)}\n`),
      "not canonical",
    ],
    ["a traversing path", (k: TarBuilder) => k.add("../etc/passwd", "x"), "unsafe path"],
    ["an absolute path", (k: TarBuilder) => k.add("/etc/passwd", "x"), "unsafe path"],
    ["a symbolic link", (k: TarBuilder) => k.link("env", "/etc/passwd"), "not a regular file"],
    ["a directory entry", (k: TarBuilder) => k.directory("secrets/more"), "not a regular file"],
    ["a duplicated path", (k: TarBuilder) => k.add("env", "DOMAIN=other.example.test\n"), "twice"],
    [
      "a journal bound to another key",
      (k: TarBuilder) => k.replace("state/api/erasure/journal.jsonl", journalForOtherKey()),
      "erasure journal is unusable",
    ],
    [
      "a platform.json of another version",
      (k: TarBuilder) => k.replace("platform.json", "{}"),
      "version 1",
    ],
    [
      "an instance-id that is not a UUID",
      (k: TarBuilder) => k.replace("instance-id", "abc\n"),
      "not a UUID",
    ],
  ])("refuses a kit with %s", async (_name, change, message) => {
    await expect(readRecoveryKit(await buildKit(change))).rejects.toThrow(message);
  });

  it("writes an instance id once and keeps it", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    expect(readInstanceId(infra)).toBeNull();
    const first = ensureInstanceId(infra);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(ensureInstanceId(infra)).toBe(first);
    expect(statSync(join(infra, "state", "instance-id")).mode & 0o777).toBe(0o644);
  });

  it("removes a temporary file a stopped render left linked to the id, and keeps the id", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    const first = ensureInstanceId(infra);
    const leftover = join(infra, "state", `.instance-id.${"a".repeat(32)}.tmp`);
    linkSync(join(infra, "state", "instance-id"), leftover);
    expect(() => readInstanceId(infra)).toThrow("The instance id file must have exactly one link");
    expect(ensureInstanceId(infra)).toBe(first);
    expect(() => statSync(leftover)).toThrow();
    expect(statSync(join(infra, "state", "instance-id")).nlink).toBe(1);
  });

  it("still refuses an id with a second link that no render left", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    ensureInstanceId(infra);
    linkSync(join(infra, "state", "instance-id"), join(infra, "state", "copy-of-instance-id"));
    expect(() => ensureInstanceId(infra)).toThrow(
      "The instance id file must have exactly one link",
    );
  });
});

describe("reading a key file", () => {
  const keyPath = () => join(tmp, "secrets-key");
  beforeEach(() => {
    writeFileSync(keyPath(), KEYS.secrets, { mode: 0o444 });
  });

  it("returns the bytes and mode of a regular file", () => {
    expect(readKeyFile(keyPath(), "The key file")).toEqual({
      bytes: Buffer.from(KEYS.secrets),
      mode: statSync(keyPath()).mode & 0o7777,
    });
  });

  it("refuses a symbolic link", () => {
    symlinkSync(keyPath(), join(tmp, "linked"));
    expect(() => readKeyFile(join(tmp, "linked"), "The key file")).toThrow(
      "The key file must be a regular file",
    );
  });

  it("refuses a file with a second hard link", () => {
    linkSync(keyPath(), join(tmp, "second"));
    expect(() => readKeyFile(keyPath(), "The key file")).toThrow(
      "The key file must have exactly one link",
    );
  });

  it("refuses an oversized file", () => {
    writeFileSync(join(tmp, "large"), "A".repeat(4097));
    expect(() => readKeyFile(join(tmp, "large"), "The key file")).toThrow(
      "The key file exceeds the size limit",
    );
  });

  it("names a missing file without its contents", () => {
    expect(() => readKeyFile(join(tmp, "missing"), "The key file")).toThrow(
      "The key file cannot be read; render the configuration first",
    );
  });
});

describe("host extension recovery", () => {
  const id = "maps-demo";
  const ref = `txn1_${"a".repeat(24)}`;
  const parent: ExtensionRecord = {
    version: 1,
    id,
    previous: null,
    pending: null,
    next: {
      transactionId: ref,
      manifest: {
        id,
        name: "Maps demo",
        services: [{ service: "demo-server", repo: "https://github.com/example/demo.git" }],
        config: [
          {
            key: "accessToken",
            secret: true,
            targets: [{ component: "service:demo-server", key: "TOKEN" }],
          },
          {
            key: "mixed",
            secret: true,
            targets: [
              { component: "service:demo-server", key: "SHARED" },
              { component: "integration:map-demo", key: "shared" },
            ],
          },
          { key: "label", targets: [{ component: "integration:map-demo", key: "label" }] },
        ],
        version: "1.0.0",
        platform: "1.0",
        integrations: [
          { id: "map-demo", artifact: "https://example.org/demo.tar.gz", sha256: "e".repeat(64) },
        ],
      },
      sourceTrust: "community",
      sourceUrl: "https://example.org/manifest.json",
      approvedGrants: {},
      state: "retained",
      settingsRef: ref,
      integrations: {
        "map-demo": { transactionId: `itx1_${"c".repeat(24)}`, digest: "f".repeat(64) },
      },
      repositories: {},
      retainedClaims: [
        { kind: "integration", name: "map-demo", source: "https://example.org/manifest.json" },
      ],
    },
  };
  const archive = { readInstalledExtensions: async () => [] };
  it("keeps retained parents in the instance archive and only referenced values in the private kit", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    const sealed = { ciphertext: "private-test-input", iv: "iv", tag: "tag", keyVersion: 1 };
    const values = [
      { key: "accessToken", sealed },
      { key: "mixed", sealed: { ...sealed, ciphertext: "shared" } },
    ];
    const { manifest } = parent.next;
    expect(() =>
      writeExtensionValues(infra, manifest, ref, [{ key: "accessToken", value: "plain" }]),
    ).toThrow(/manifest/);
    expect(() => writeExtensionValues(infra, manifest, ref, [{ key: "label", sealed }])).toThrow(
      /manifest/,
    );
    const hidden = {
      key: "mixed",
      dormant: true as const,
      publisher: "https://example.org/manifest.json",
      trust: "community" as const,
      targets: [
        { component: "service:demo-server", key: "SHARED" },
        { component: "integration:map-demo", key: "shared" },
      ],
      sealed: { ...sealed, ciphertext: "dormant" },
    };
    const next = { ...parent.next, dormantGenerated: ["mixed"] };
    writeExtensionValues(infra, manifest, ref, [...values, hidden], next.dormantGenerated);
    writeExtensionValues(infra, manifest, ref.replaceAll("a", "b"), [
      { key: "label", value: "staged" },
    ]);
    writeExtensionRecord(infra, { ...parent, next });
    await writeExtensionState(infra, join(tmp, "state.gz"), archive);
    await writeRecoveryKit(infra, join(tmp, "kit.tar"));
    const kit = await readRecoveryKit(join(tmp, "kit.tar"));
    expect(kit.unknownPaths).toEqual([]);
    expect(kit.entries.get("extension-settings.json")?.bytes.toString()).not.toContain("staged");
    const restored = join(tmp, "fresh");
    await restoreExtensionState(restored, join(tmp, "state.gz"));
    expect(stableExtensionRecords(restored)).toEqual([next]);
    expect(() => readExtensionValues(restored, parent.next)).toThrow();
    expect(() => restoreExtensionValues(restored, new Map())).toThrow(/do not match/);
    expect(() =>
      restoreExtensionValues(
        restored,
        new Map([
          [
            "extension-settings.json",
            {
              bytes: Buffer.from(
                JSON.stringify([{ id, ref, values: [{ key: "mixed", value: "plain" }] }]),
              ),
            },
          ],
        ]),
      ),
    ).toThrow(/manifest/);
    restoreExtensionValues(restored, kit.entries);
    restoreExtensionValues(restored, kit.entries);
    expect(readExtensionValues(restored, next)).toEqual(values);
    expect(readExtensionValues(restored, next, true)).toEqual([...values, hidden]);
  });
  it("allows settings to change only the transaction and private reference", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    const previous = { ...parent.next, state: "enabled" as const };
    const transactionId = `txn1_${"b".repeat(24)}`;
    const next = { ...previous, transactionId, settingsRef: transactionId };
    const edit: ExtensionRecord = {
      ...parent,
      previous,
      next,
      pending: {
        action: "settings",
        phase: "published",
        transactionId,
        selectionBefore: { roots: [], source: "file" },
        addedRoots: [],
        runningBefore: [],
        resourcesBefore: { roles: [], schemas: [], volumes: [], networks: [] },
      },
    };
    writeExtensionRecord(infra, edit);
    const changes: Partial<ExtensionRecord["next"]>[] = [
      { manifest: { ...next.manifest, version: "2.0.0" } },
      { state: "disabled" },
      { sourceTrust: "verified" },
      { sourceUrl: "https://example.org/replaced.json" },
      { catalogUrl: "https://example.org/catalog.json" },
      { approvedGrants: { "demo-server": ["gpu"] } },
      {
        repositories: {
          ["a".repeat(16)]: { transactionId, commit: "b".repeat(40), digest: "c".repeat(64) },
        },
      },
      {
        integrations: {
          "map-demo": { transactionId: `itx1_${"b".repeat(24)}`, digest: "d".repeat(64) },
        },
      },
      { retainedClaims: [] },
    ];
    for (const change of changes)
      expect(() =>
        writeExtensionRecord(infra, { ...edit, next: { ...next, ...change } }),
      ).toThrow();
    expect(readExtensionRecord(infra, id)).toEqual(edit);
  });

  it("keeps the previous complete decision on interrupted replace and refuses pending snapshots", async () => {
    const infra = await infraWithKeysJournalAndGeneration();
    writeExtensionRecord(infra, parent);
    const transactionId = `txn1_${"b".repeat(24)}`;
    const intent: ExtensionRecord = {
      ...parent,
      previous: parent.next,
      next: { ...parent.next, transactionId },
      pending: {
        action: "purge",
        phase: "prepared",
        transactionId,
        selectionBefore: { roots: ["postgis"], source: "file" },
        addedRoots: [],
        runningBefore: ["postgis"],
        resourcesBefore: { roles: ["demo"], schemas: [], volumes: [], networks: [] },
      },
    };
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw Error("interrupted");
    });
    expect(() => writeExtensionRecord(infra, intent)).toThrow(/interrupted/);
    expect(readExtensionRecord(infra, id)).toEqual(parent);
    if (!intent.pending) throw Error("Missing intent");
    for (const phase of ["prepared", "published"] as const) {
      const record = { ...intent, pending: { ...intent.pending, phase } };
      writeExtensionRecord(infra, record);
      expect(readExtensionRecord(infra, id)).toEqual(record);
      await expect(writeExtensionState(infra, join(tmp, "state.gz"), archive)).rejects.toThrow(
        /in progress/,
      );
      await expect(writeRecoveryKit(infra, join(tmp, "kit.tar"))).rejects.toThrow(/in progress/);
    }
  });
});
