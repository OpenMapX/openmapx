import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootLeaseAdmission } from "@openmapx/core/build-artifacts";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { heldTargets } from "../../core/src/build-artifacts/__fixtures__/held-targets";
import { registerDataCommands } from "../src/commands/data";
import { withHostTargets } from "../src/lib/host-effect";
import * as downloads from "../src/lib/openfreemap-download";
import * as hashes from "../src/lib/sha256-file";
import { changeTachyon, tachyonStatus, withTachyonWriter } from "../src/lib/tachyon";
import { date, registry, shard } from "./helpers/tachyon";

// Retries follow each other without a pause.
vi.mock("node:timers/promises", async (original) => ({
  ...(await original<typeof import("node:timers/promises")>()),
  setTimeout: vi.fn(),
}));

// Counts down the steps that change files. A killed command changes none from then on.
const steps = vi.hoisted(() => ({ left: Number.POSITIVE_INFINITY }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const step =
    <Args extends unknown[], Result>(change: (...args: Args) => Result) =>
    (...args: Args) => {
      if (steps.left-- <= 0) throw Error("killed");
      return change(...args);
    };
  return {
    ...fs,
    chmodSync: step(fs.chmodSync),
    linkSync: step(fs.linkSync),
    mkdirSync: step(fs.mkdirSync),
    renameSync: step(fs.renameSync),
    rmSync: step(fs.rmSync),
    writeFileSync: step(fs.writeFileSync),
  };
});

/** Whether the command was killed before it had finished all its steps. */
async function killedAfter(count: number, command: () => Promise<void>) {
  steps.left = count;
  try {
    await command();
    return false;
  } catch (error) {
    if ((error as Error).message !== "killed") throw error;
    return true;
  } finally {
    steps.left = Number.POSITIVE_INFINITY;
  }
}

let root: string;
let live: string;
beforeEach(() => {
  vi.spyOn(downloads, "availableBytes").mockReturnValue(10 * 1024 ** 3);
  root = mkdtempSync(join(tmpdir(), "tachyon-"));
  live = join(root, "data/tachyon");
  mkdirSync(live, { recursive: true });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("previews and installs the whole catalogue on a fresh instance, including world places", async () => {
  const de = shard("de");
  const world = shard("world");
  registry({ de, world });
  await changeTachyon(root, "download", [], true);
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining(`${de.length + world.length} bytes`),
  );
  expect(existsSync(join(live, "de.idx"))).toBe(false);
  await changeTachyon(root, "download", []);
  expect(readFileSync(join(live, "de.idx"))).toEqual(de);
  expect(readFileSync(join(live, "world.idx"))).toEqual(world);
});

it("refreshes only installed indexes until planet is requested, skipping current files", async () => {
  registry({ de: shard("de"), nl: shard("nl"), world: shard("world") });
  writeFileSync(join(live, "de.idx"), shard("de", 3));
  await changeTachyon(root, "download", []);
  expect(readFileSync(join(live, "de.idx"))).toEqual(shard("de"));
  expect(existsSync(join(live, "nl.idx"))).toBe(false);
  expect(existsSync(join(live, "world.idx"))).toBe(false);
  await changeTachyon(root, "download", ["planet"]);
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining(`${shard("nl").length + shard("world").length} bytes`),
  );
  expect(readFileSync(join(live, "nl.idx"))).toEqual(shard("nl"));
  expect(readFileSync(join(live, "world.idx"))).toEqual(shard("world"));
});

it("rejects unsafe catalogue keys before staging a worldwide download", async () => {
  registry({ de: shard("de"), world: shard("world"), "../escape": shard("../escape") });
  await expect(changeTachyon(root, "download", [])).rejects.toThrow("Invalid Tachyon index code");
  expect(existsSync(join(live, "de.idx"))).toBe(false);
});

it("preserves the previous v3 file across a repeat download and rolls back only that country", async () => {
  const active = join(live, "de.idx");
  writeFileSync(active, shard("de", 3));
  registry({ de: shard("de"), world: shard("world") });
  await changeTachyon(root, "download", ["DE", "world"]);
  await changeTachyon(root, "download", ["de"]);
  expect(readFileSync(active)).toEqual(shard("de"));
  tachyonStatus(root);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("de.idx.previous  v3"));
  await changeTachyon(root, "rollback", ["de"]);
  expect(readFileSync(active)).toEqual(shard("de", 3));
  expect(readFileSync(join(live, "world.idx"))).toEqual(shard("world"));
});

it.each([
  ["corrupt", shard("nl"), /SHA-256/],
  ["swapped", shard("be"), /nl/],
  ["unreviewed", shard("nl", 4, ["new supplier"]), /sources/],
] as const)("leaves every live file alone when the last index is %s", async (kind, file, error) => {
  const active = join(live, "de.idx");
  writeFileSync(active, shard("de", 3));
  registry({ de: shard("de"), nl: file }, kind === "corrupt" ? "nl" : undefined);
  await expect(changeTachyon(root, "download", ["de", "nl"])).rejects.toThrow(error);
  expect(readFileSync(active)).toEqual(shard("de", 3));
  expect(existsSync(join(live, ".update"))).toBe(false);
  expect(existsSync(join(live, "nl.idx"))).toBe(false);
});

it("shows a readable backup beside a broken live file and refuses unknown v4 layouts", async () => {
  const active = join(live, "de.idx");
  writeFileSync(active, "truncated");
  writeFileSync(`${active}.previous`, shard("de", 3));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  expect(tachyonStatus(root)).toBe(false);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("de.idx.previous  v3"));
  await changeTachyon(root, "rollback", ["de"]);
  writeFileSync(`${active}.previous`, shard("de", 4, [], 9));
  await expect(changeTachyon(root, "rollback", ["de"])).rejects.toThrow("Unsupported v4 layout");
  expect(readFileSync(active)).toEqual(shard("de", 3));
});

it("refreshes released files only, respecting opt-out, manual replacements and rollback", async () => {
  const env = join(root, ".env");
  writeFileSync(env, "", { mode: 0o600 });
  const refresh = () => changeTachyon(root, "refresh", []);
  const offline = vi.fn(() => {
    throw Error("unexpected network");
  });
  vi.stubGlobal("fetch", offline);
  await refresh();
  const original = shard("lu");
  const active = join(live, "lu.idx");
  writeFileSync(active, original);
  await refresh();
  registry({ lu: original, de: shard("de") });
  await changeTachyon(root, "download", ["lu"]);
  const updated = shard("lu", 4, ["BD-Adresses (CACLR), ACT Luxembourg (CC0)"]);
  writeFileSync(env, "TACHYON_AUTO_REFRESH=false");
  vi.stubGlobal("fetch", offline);
  await refresh();
  expect(offline).not.toHaveBeenCalled();
  writeFileSync(env, "");
  registry({ lu: updated, de: shard("de") });
  writeFileSync(active, shard("lu", 3));
  await refresh();
  expect(readFileSync(active)).toEqual(shard("lu", 3));
  writeFileSync(active, original);
  await refresh();
  expect(readFileSync(active)).toEqual(updated);
  expect(existsSync(join(live, "de.idx"))).toBe(false);
  await changeTachyon(root, "rollback", ["lu"]);
  vi.stubGlobal("fetch", offline);
  await refresh();
  expect(readFileSync(active)).toEqual(original);
  expect(offline).not.toHaveBeenCalled();
});

it("checks all staged bytes before any transfer, counting neither unchanged indexes nor hard-linked backups", async () => {
  writeFileSync(join(root, ".env"), "", { mode: 0o600 });
  const lu = shard("lu");
  const de = shard("de");
  const world = shard("world");
  writeFileSync(join(live, "de.idx"), de);
  const transfers = registry({ de, lu, world });
  const reserve = 5 * 1024 ** 3;
  const space = vi
    .mocked(downloads.availableBytes)
    .mockReturnValue(reserve + lu.length + world.length - 1);
  await expect(changeTachyon(root, "download", ["planet"])).rejects.toThrow(/space/);
  expect(transfers).toEqual([]);
  expect(existsSync(join(live, ".update"))).toBe(false);
  space.mockReturnValue(reserve + lu.length + world.length);
  await changeTachyon(root, "download", ["planet"]);
  expect(transfers).toEqual([lu, world]);

  const updated = shard("lu", 4, ["BD-Adresses (CACLR), ACT Luxembourg (CC0)"]);
  const refreshes = registry({ de, lu: updated, world });
  space.mockReturnValue(reserve + updated.length - 1);
  await expect(changeTachyon(root, "refresh", [])).rejects.toThrow(/space/);
  expect(refreshes).toEqual([]);
  expect(readFileSync(join(live, "lu.idx"))).toEqual(lu);
  space.mockReturnValue(reserve + updated.length);
  await changeTachyon(root, "refresh", []);
  expect(readFileSync(join(live, "lu.idx.previous"))).toEqual(lu);
  expect(refreshes).toEqual([updated]);
});

it.each([{ codes: [] }, { codes: ["planet"] }])(
  "remembers worldwide intent for $codes, keeping rollbacks and custom files intact",
  async ({ codes }) => {
    writeFileSync(join(root, ".env"), "", { mode: 0o600 });
    const initial = { lu: shard("lu"), world: shard("world") };
    registry(initial);
    await changeTachyon(root, "download", codes);
    const updated = {
      ...initial,
      lu: shard("lu", 4, ["BD-Adresses (CACLR), ACT Luxembourg (CC0)"]),
    };
    registry(updated);
    await changeTachyon(root, "refresh", []);
    await changeTachyon(root, "rollback", ["lu"]);
    const custom = shard("de", 3);
    writeFileSync(join(live, "de.idx"), custom);
    const nl = shard("nl");
    const transfers = registry({ ...updated, de: shard("de"), nl });
    await changeTachyon(root, "refresh", []);
    expect(transfers).toEqual([nl]);
    expect(readFileSync(join(live, "nl.idx"))).toEqual(nl);
    expect(readFileSync(join(live, "lu.idx"))).toEqual(initial.lu);
    expect(readFileSync(join(live, "de.idx"))).toEqual(custom);
    expect(existsSync(join(live, "de.idx.sha256"))).toBe(false);
    rmSync(join(live, "nl.idx"));
    await changeTachyon(root, "refresh", []);
    expect(existsSync(join(live, "nl.idx"))).toBe(false);
  },
);

it("never infers worldwide intent from world, a full named set or a planet preview", async () => {
  writeFileSync(join(root, ".env"), "", { mode: 0o600 });
  const initial = { de: shard("de"), world: shard("world") };
  registry(initial);
  await changeTachyon(root, "download", ["de", "world"]);
  const transfers = registry({ ...initial, nl: shard("nl") });
  await changeTachyon(root, "download", ["planet"], true);
  await changeTachyon(root, "refresh", []);
  expect(transfers).toEqual([]);
});

it("defers scheduled downloads during a restore", async () => {
  writeFileSync(join(root, ".env"), "", { mode: 0o600 });
  registry({ de: shard("de") });
  await changeTachyon(root, "download", ["de"]);
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "state/restore-instance.json"), '{"version":1,"completedAt":null}');
  vi.stubGlobal("fetch", () => {
    throw Error("unexpected network");
  });
  await changeTachyon(root, "refresh", []);
});

it("protects a local build installed while a newly published country is downloading", async () => {
  writeFileSync(join(root, ".env"), "", { mode: 0o600 });
  const initial = { de: shard("de"), world: shard("world") };
  registry(initial);
  await changeTachyon(root, "download", []);
  const custom = shard("nl", 3);
  registry({ ...initial, nl: shard("nl") }, undefined, () =>
    writeFileSync(join(live, "nl.idx"), custom),
  );
  await expect(changeTachyon(root, "refresh", [])).rejects.toThrow(/changed/i);
  expect(readFileSync(join(live, "nl.idx"))).toEqual(custom);
  expect(existsSync(join(live, "nl.idx.sha256"))).toBe(false);
});

it("stops cleanly on a signal, releasing Tachyon and leaving the installed indexes alone", async () => {
  const old = shard("de", 3);
  writeFileSync(join(live, "de.idx"), old);
  const transfers = registry({ de: shard("de"), nl: shard("nl") }, undefined, () => {
    process.emit("SIGTERM");
  });
  const hash = vi.spyOn(hashes, "sha256File");
  await expect(
    withTachyonWriter(root, "download", (cancel) =>
      changeTachyon(root, "download", ["de", "nl"], false, undefined, cancel),
    ),
  ).rejects.toThrow("Interrupted");
  expect(transfers).toHaveLength(1);
  expect(readFileSync(join(live, "de.idx"))).toEqual(old);
  expect(readdirSync(live)).toEqual(["de.idx"]);
  expect(heldTargets(root)).toEqual([]);
  // Hashing a file of several gigabytes stops as well.
  expect(hash).toHaveBeenCalledWith(join(live, "de.idx"), expect.any(AbortSignal));
  await expect(hashes.sha256File(join(live, "de.idx"), AbortSignal.abort())).rejects.toThrow(
    "aborted",
  );
});

const installed = () =>
  Object.fromEntries(
    readdirSync(live).map((name) => [name, readFileSync(join(live, name), "latin1")]),
  );
const stored = (name: string) => readFileSync(join(live, name), "latin1");
const refresh = () => changeTachyon(root, "refresh", []);

it("installs everything or nothing when a worldwide download is killed at any step", async () => {
  writeFileSync(join(root, ".env"), "", { mode: 0o600 });
  registry({ de: shard("de"), nl: shard("nl"), world: shard("world") });
  const download = () => changeTachyon(root, "download", ["planet"]);
  const start = () => {
    rmSync(live, { recursive: true });
    mkdirSync(live);
    writeFileSync(join(live, "de.idx"), shard("de", 3));
    writeFileSync(join(live, "de.idx.previous"), "older");
    return installed();
  };
  const before = start();
  await download();
  const after = installed();
  expect(after["de.idx.previous"]).toEqual(before["de.idx"]);
  const outcomes = [];
  for (let count = 0, killed = true; killed; count += 1) {
    start();
    killed = await killedAfter(count, download);
    // The command that finishes the update can be killed as well.
    await killedAfter(2, refresh);
    await killedAfter(5, refresh);
    await refresh();
    const outcome = installed();
    outcomes.push(outcome["de.idx"] === before["de.idx"] ? "before" : "after");
    expect(outcome).toEqual(outcomes.at(-1) === "before" ? before : after);
  }
  expect(outcomes.join(" ")).toMatch(/^(before )+after( after)+$/);
});

it("rolls back only to the file that status showed, also after a killed download", async () => {
  registry({ de: shard("de") });
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const active = join(live, "de.idx");
  const dated = (day: string) =>
    Buffer.from(shard("de").toString("latin1").replace(date, day), "latin1");
  const outcomes = new Set<string>();
  for (let count = 0, killed = true; killed; count += 1) {
    rmSync(live, { recursive: true });
    mkdirSync(live);
    writeFileSync(active, dated("2026-12-12"));
    writeFileSync(`${active}.previous`, dated("2026-12-11"));
    killed = await killedAfter(count, () => changeTachyon(root, "download", ["de"]));
    const shown = readFileSync(`${active}.previous`);
    errors.mockClear();
    tachyonStatus(root);
    const waiting = errors.mock.calls.flat().join().includes("An interrupted update is waiting");
    if (waiting) {
      await expect(changeTachyon(root, "rollback", ["de"])).rejects.toThrow(
        /^Nothing was rolled back\. .* Installed now: de\.idx 2026-12-13\. .* repeat the command/,
      );
      expect(readFileSync(active)).toEqual(shard("de"));
      await changeTachyon(root, "rollback", ["de"]);
      expect(readFileSync(active)).toEqual(dated("2026-12-12"));
    } else {
      await changeTachyon(root, "rollback", ["de"]);
      expect(readFileSync(active)).toEqual(shown);
    }
    outcomes.add(`${waiting} ${shown.equals(dated("2026-12-11"))}`);
  }
  // Killed while preparing, before and after the previous file was replaced, and not killed.
  expect([...outcomes]).toEqual(["false true", "true true", "true false", "false false"]);
});

it("never replaces a local build that was installed after a command was killed", async () => {
  writeFileSync(join(root, ".env"), "", { mode: 0o600 });
  registry({ de: shard("de") });
  const custom = shard("de", 3, ["mine"]);
  for (let count = 0; ; count += 1) {
    rmSync(live, { recursive: true });
    mkdirSync(live);
    writeFileSync(join(live, "de.idx"), shard("de", 3));
    if (!(await killedAfter(count, () => changeTachyon(root, "download", ["de"])))) break;
    writeFileSync(join(root, "custom.idx"), custom);
    renameSync(join(root, "custom.idx"), join(live, "de.idx"));
    await refresh();
    expect(readFileSync(join(live, "de.idx"))).toEqual(custom);
    expect(existsSync(join(live, ".update"))).toBe(false);
  }
});

it("removes an unfinished update without touching the installed files", async () => {
  writeFileSync(join(root, ".env"), "", { mode: 0o600 });
  registry({ de: shard("de"), world: shard("world") });
  await changeTachyon(root, "download", ["planet"]);
  const before = installed();
  const stage = join(live, ".update");
  mkdirSync(stage);
  writeFileSync(join(stage, "de.idx"), "partial");
  writeFileSync(join(stage, ".planet.json"), "", { mode: 0o600 });
  await refresh();
  expect(installed()).toEqual(before);
});

it("finishes an update whose last steps failed", async () => {
  writeFileSync(join(root, ".env"), "", { mode: 0o600 });
  registry({ de: shard("de"), world: shard("world") });
  const blocked = join(live, "de.idx.sha256");
  mkdirSync(blocked);
  await expect(changeTachyon(root, "download", ["de", "world"])).rejects.toThrow(blocked);
  rmSync(blocked, { recursive: true });
  await refresh();
  expect(readdirSync(live).sort()).toEqual([
    "de.idx",
    "de.idx.sha256",
    "world.idx",
    "world.idx.sha256",
  ]);
});

it("installs only undamaged files of a killed update, and the next refresh gets the others", async () => {
  writeFileSync(join(root, ".env"), "", { mode: 0o600 });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const active = join(live, "lu.idx");
  const staged = join(live, ".update", "lu.idx");
  const old = shard("lu");
  const lu = shard("lu", 4, ["BD-Adresses (CACLR), ACT Luxembourg (CC0)"]);
  const seen = new Set<string>();
  for (let count = 0; ; count += 1) {
    rmSync(live, { recursive: true });
    mkdirSync(live);
    registry({ lu: old, world: shard("world") });
    await changeTachyon(root, "download", ["planet"]);
    const before = installed();
    const published = { lu, nl: shard("nl"), world: shard("world") };
    registry(published);
    if (!(await killedAfter(count, refresh))) break;
    if (!existsSync(join(live, ".update", "ready.json"))) continue;
    const replaced = !existsSync(staged);
    const enrolled = stored("lu.idx.sha256") !== before["lu.idx.sha256"];
    writeFileSync(replaced ? active : staged, count % 2 ? "truncated" : Buffer.alloc(lu.length, 7));
    vi.stubGlobal("fetch", () => {
      throw Error("offline");
    });
    await expect(refresh()).rejects.toThrow("offline");
    expect(existsSync(join(live, ".update"))).toBe(false);
    expect(readFileSync(join(live, "nl.idx"))).toEqual(shard("nl"));
    seen.add(`${replaced} ${enrolled}`);
    if (enrolled) continue;
    // The checksum still belongs to the file that this command had installed.
    expect(stored("lu.idx.sha256")).toEqual(before["lu.idx.sha256"]);
    if (replaced) continue;
    expect(readFileSync(active)).toEqual(old);
    registry(published);
    await refresh();
    expect(readFileSync(active)).toEqual(lu);
    expect(readFileSync(join(live, "nl.idx"))).toEqual(shard("nl"));
    expect(JSON.parse(stored(".planet.json"))).toEqual(["lu", "world", "nl"]);
  }
  expect([...seen]).toEqual(["false false", "true false", "true true"]);
});

it.each([
  ["list of what it replaces", "ready.json", "{"],
  ["selection", ".planet.json", "["],
  ["checksum", "de.idx.sha256", "0123"],
])(
  "leaves the installed files alone when the %s of a killed update is damaged",
  async (_, name, content) => {
    registry({ de: shard("de"), world: shard("world") });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const active = join(live, "de.idx");
    const update = join(live, ".update");
    for (let count = 0; !existsSync(join(update, "ready.json")); count += 1) {
      writeFileSync(active, shard("de", 3));
      await killedAfter(count, () => changeTachyon(root, "download", ["planet"]));
    }
    writeFileSync(join(update, name), content);
    vi.stubGlobal("fetch", () => {
      throw Error("offline");
    });
    await expect(changeTachyon(root, "download", ["planet"])).rejects.toThrow(
      name === "ready.json" ? "is not what an interrupted Tachyon command leaves" : "offline",
    );
    expect(readFileSync(active)).toEqual(shard("de", name === ".planet.json" ? 4 : 3));
    expect(existsSync(join(live, ".planet.json"))).toBe(false);
    if (name === "ready.json") expect(readdirSync(live).sort()).toEqual([".update", "de.idx"]);
  },
);

it("touches no staging directory that it did not create", async () => {
  registry({ de: shard("de") });
  const stage = join(live, ".update");
  const other = join(root, "other");
  mkdirSync(other);
  writeFileSync(join(other, "de.idx.previous"), "mine");
  symlinkSync(other, stage);
  const refused = "is not what an interrupted Tachyon command leaves";
  await expect(changeTachyon(root, "download", ["de"])).rejects.toThrow(refused);
  expect(readdirSync(other)).toEqual(["de.idx.previous"]);
  rmSync(stage);
  mkdirSync(stage);
  for (const name of ["de.idx.previous", "notes.txt"]) {
    writeFileSync(join(stage, name), "mine");
    await expect(changeTachyon(root, "download", ["de"])).rejects.toThrow(refused);
    expect(readdirSync(stage)).toEqual([name]);
    expect(readdirSync(live)).toEqual([".update"]);
    rmSync(join(stage, name));
  }
});

it("repeats a dropped transfer from the start, but not without end", async () => {
  const de = shard("de");
  registry({ de });
  const answer = fetch;
  let failures: (() => Response)[] = [
    () => new Response(null, { status: 503 }),
    () => {
      let sent = false;
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (sent) controller.error(new TypeError("terminated"));
            else controller.enqueue(new Uint8Array(de.subarray(0, 50)));
            sent = true;
          },
        }),
      );
    },
  ];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const response = await answer(url, init);
    const { byteLength } = await response.clone().arrayBuffer();
    return (byteLength === de.length && failures.shift()?.()) || response;
  });
  await changeTachyon(root, "download", ["de"]);
  expect(failures).toEqual([]);
  expect(readFileSync(join(live, "de.idx"))).toEqual(de);

  rmSync(join(live, "de.idx"));
  failures = Array.from({ length: 4 }, () => () => new Response(null, { status: 503 }));
  await expect(changeTachyon(root, "download", ["de"])).rejects.toThrow("HTTP 503");
  expect(failures).toHaveLength(1);
});

it("defers a refresh during another operation and reports one held past its deadline", async () => {
  const infraDir = join(root, "infra/docker");
  mkdirSync(infraDir, { recursive: true });
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw Error(`exit ${code}`);
  });
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const waitMs = rootLeaseAdmission.waitMs;
  rootLeaseAdmission.waitMs = 300;
  const refreshDuring = (budgetMs: number) => {
    const program = new Command();
    registerDataCommands(program);
    return withHostTargets(
      { kind: "data.tachyon.download", targets: ["tachyon"], budgetMs, contained: () => true },
      () => program.parseAsync(["data", "tachyon", "refresh"], { from: "user" }),
    );
  };
  try {
    await refreshDuring(60_000);
    expect(errors).not.toHaveBeenCalled();
    await expect(refreshDuring(200)).rejects.toThrow("exit 1");
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("Its deadline has passed"));
  } finally {
    rootLeaseAdmission.waitMs = waitMs;
  }
});
