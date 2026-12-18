import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BACKUP_CHECKS_FILE,
  BACKUP_CHECKS_MAX_BYTES,
  checksFor,
  componentDigests,
  migrateBackupChecks,
  readBackupChecks,
  updateBackupChecks,
} from "../backup-checks";
import { type BackupManifest, parseBackupManifest } from "../backup-manifest";

// Frozen once released: agent N+1 must read the record agent N wrote. Never
// edit the fixture; a later release adds fields, which every reader ignores.
const PINNED_FIXTURE_DIGESTS = {
  "backup-checks-v1.json": "d86a19fe2034ba86185491ae842a452fcaf9ffd0149e7415b94f6fb29689b529",
  // Every later release must read the restore tests this record holds.
  "backup-checks-v1-restore-tests.json":
    "aa081a9620535dea3f260e73e956aee339097615bf07b39e97d058da8c200029",
} as const;

const readFixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url)).toString("utf8");
const readFixtureJson = (name: string) => JSON.parse(readFixture(name)) as unknown;

const T = "2026-12-01T04:30:00.000Z";
const EARLIER = "2026-12-20T04:23:00.000Z";

let infra: string;
let m: BackupManifest;
const checksPath = () => join(infra, BACKUP_CHECKS_FILE);
const writeChecks = (text: string) => {
  mkdirSync(dirname(checksPath()), { recursive: true });
  writeFileSync(checksPath(), text);
};
const withComponentDigest = (manifest: BackupManifest, index: number, sha256: string) => ({
  ...manifest,
  components: manifest.components.map((component, i) =>
    i === index ? { ...component, sha256 } : component,
  ),
});

beforeEach(() => {
  infra = mkdtempSync(join(tmpdir(), "openmapx-backup-checks-"));
  mkdirSync(join(infra, "backups", "b1"), { recursive: true });
  m = {
    ...parseBackupManifest(readFixtureJson("backup-manifest-format-1.json"), "fixture"),
    name: "b1",
  };
});
afterEach(() => rmSync(infra, { recursive: true, force: true }));

describe("backup check record version 1", () => {
  it("moves an existing record intact when no newer history exists", async () => {
    const old = join(infra, "state/ops-agent/backup-checks.json");
    mkdirSync(dirname(old), { recursive: true });
    const history = readFixture("backup-checks-v1-restore-tests.json");
    writeFileSync(old, history);
    await migrateBackupChecks(infra);
    expect(statSync(old, { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(checksPath(), "utf8")).toBe(history);
  });

  it("merges both histories by name and does not duplicate tests after interruption", async () => {
    const old = join(infra, "state/ops-agent/backup-checks.json");
    const entry = {
      components: componentDigests(m),
      integrity: { at: T, ok: false },
      restoreTest: null,
    };
    const restore = { at: T, backup: "b1", ok: true, skipped: null, durationMs: 3, message: null };
    const prior = JSON.stringify({
      version: 1,
      backups: { b1: entry, b2: entry },
      lastPrune: { at: T, ok: false },
      restoreTests: [restore],
    });
    writeChecks(
      JSON.stringify({
        version: 1,
        backups: { b2: { ...entry, integrity: { at: EARLIER, ok: true } } },
        restoreTests: [{ ...restore, at: EARLIER }],
      }),
    );
    writeFileSync(old, prior);
    const expected = readBackupChecks(infra);
    expect(expected.backups.b1?.integrity?.ok).toBe(false);
    expect(expected.backups.b2?.integrity?.ok).toBe(true);
    expect(expected.lastPrune?.ok).toBe(false);
    expect(expected.restoreTests.map((test) => test.at)).toEqual([EARLIER, T]);
    await migrateBackupChecks(infra);
    writeFileSync(old, prior);
    await migrateBackupChecks(infra);
    expect(readBackupChecks(infra)).toEqual(expected);
  });

  it("keeps the committed fixture byte for byte", () => {
    for (const [name, digest] of Object.entries(PINNED_FIXTURE_DIGESTS)) {
      const bytes = readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
      expect(createHash("sha256").update(bytes).digest("hex"), name).toBe(digest);
    }
  });

  it("parses the committed v1 fixture; extra fields at every level keep every entry", () => {
    writeChecks(readFixture("backup-checks-v1.json"));
    const record = readBackupChecks(infra);
    expect(Object.keys(record.backups)).toEqual(["2026-12-01T04-23-00Z"]);
    expect(record.backups["2026-12-01T04-23-00Z"]?.restoreTest).toEqual({
      at: "2026-12-02T03:00:00.000Z",
      ok: true,
      durationMs: 754000,
      skipped: null,
    });
    expect(record.lastPrune).toEqual({
      at: "2026-12-02T04:00:00.000Z",
      ok: false,
      problems: ["2026-11-01T04-23-00Z", "unlisted entry"],
    });
    const extended = JSON.parse(readFixture("backup-checks-v1.json"));
    extended.futureTop = 1;
    extended.backups["2026-12-01T04-23-00Z"].futureEntry = { x: 1 };
    extended.backups["2026-12-01T04-23-00Z"].integrity.futureField = "y";
    extended.lastPrune.futureField = [];
    writeChecks(JSON.stringify(extended));
    const read = readBackupChecks(infra);
    expect(read.backups["2026-12-01T04-23-00Z"]?.integrity).toEqual({
      at: "2026-12-01T04:30:00.000Z",
      ok: true,
    });
    expect(read.lastPrune?.ok).toBe(false);
  });

  it("matches the committed fixture against the format 1 manifest it was taken of", () => {
    writeChecks(readFixture("backup-checks-v1.json"));
    expect(
      checksFor(readBackupChecks(infra), { ...m, name: "2026-12-01T04-23-00Z" })?.integrity,
    ).toEqual({ at: "2026-12-01T04:30:00.000Z", ok: true });
  });

  it("keeps restoreTests and reads the fixture with it; an unknown top-level field is ignored", () => {
    writeChecks(readFixture("backup-checks-v1-restore-tests.json"));
    const record = readBackupChecks(infra);
    expect(record.restoreTests).toEqual([
      {
        at: "2026-12-08T05:00:00.000Z",
        backup: "2026-12-08T04-23-00Z",
        ok: false,
        durationMs: 1290000,
        skipped: null,
        message: "pg_restore exited with code 1",
      },
      {
        at: "2026-12-01T05:00:00.000Z",
        backup: "2026-12-01T04-23-00Z",
        ok: false,
        durationMs: 0,
        skipped: "disk",
        message: null,
      },
      {
        at: "2026-11-24T05:00:00.000Z",
        backup: "2026-11-24T04-23-00Z",
        ok: true,
        durationMs: 754000,
        skipped: null,
        message: "Free space on the Docker filesystem could not be measured",
      },
    ]);
    expect(record.backups["2026-12-08T04-23-00Z"]?.restoreTest).toMatchObject({ ok: false });
    const extended = JSON.parse(readFixture("backup-checks-v1-restore-tests.json"));
    extended.futureTop = { x: 1 };
    extended.restoreTests[0].futureField = "y";
    writeChecks(JSON.stringify(extended));
    expect(readBackupChecks(infra).restoreTests).toEqual(record.restoreTests);
  });

  it("reads a test's reason, an unknown one as other, and still reads the fixture without reasons", async () => {
    const fixture = JSON.parse(readFixture("backup-checks-v1-restore-tests.json"));
    const [failed, skipped, passed] = fixture.restoreTests;
    fixture.restoreTests = [
      { ...failed, reason: "restore_failed" },
      { ...failed, reason: "a_later_reason" },
      { ...failed, reason: null },
      skipped,
      passed,
    ];
    writeChecks(JSON.stringify(fixture));
    const tests = readBackupChecks(infra).restoreTests;
    expect(tests.map((test) => test.reason)).toEqual([
      "restore_failed",
      "other",
      undefined,
      undefined,
      undefined,
    ]);
    expect(tests[2]).not.toHaveProperty("reason");
    await updateBackupChecks(infra, () => {});
    const written = JSON.parse(readFileSync(join(infra, BACKUP_CHECKS_FILE), "utf8"));
    expect(written.restoreTests[0].reason).toBe("restore_failed");
    expect(written.restoreTests[1].reason).toBe("other");
    expect(written.restoreTests[3]).not.toHaveProperty("reason");

    writeChecks(readFixture("backup-checks-v1-restore-tests.json"));
    const fromFixture = readBackupChecks(infra).restoreTests;
    expect(fromFixture).toHaveLength(3);
    expect(fromFixture.every((test) => !("reason" in test))).toBe(true);
  });

  it("keeps a restore test whose skip cause a later release added, read as other", async () => {
    const fixture = JSON.parse(readFixture("backup-checks-v1-restore-tests.json"));
    const [, skipped, passed] = fixture.restoreTests;
    fixture.restoreTests = [{ ...skipped, skipped: "a_later_cause" }, skipped, passed];
    writeChecks(JSON.stringify(fixture));
    const tests = readBackupChecks(infra).restoreTests;
    expect(tests.map((test) => test.skipped)).toEqual(["other", "disk", null]);
    await updateBackupChecks(infra, () => {});
    const written = JSON.parse(readFileSync(join(infra, BACKUP_CHECKS_FILE), "utf8"));
    expect(written.restoreTests[0].skipped).toBe("other");

    writeChecks(readFixture("backup-checks-v1-restore-tests.json"));
    expect(readBackupChecks(infra).restoreTests.map((test) => test.skipped)).toEqual([
      null,
      "disk",
      null,
    ]);
  });

  it("reads a record without restoreTests as having none", () => {
    writeChecks(readFixture("backup-checks-v1.json"));
    expect(readBackupChecks(infra).restoreTests).toEqual([]);
  });

  it("drops only a restore test it cannot hold and keeps at most sixteen", () => {
    const fixture = JSON.parse(readFixture("backup-checks-v1-restore-tests.json"));
    const [newest, skipped] = fixture.restoreTests;
    fixture.restoreTests = [
      { ...newest, skipped: 7 },
      { ...newest, message: "m".repeat(257) },
      { ...newest, backup: "../b1" },
      "not a test",
      ...Array.from({ length: 20 }, () => skipped),
    ];
    writeChecks(JSON.stringify(fixture));
    const tests = readBackupChecks(infra).restoreTests;
    expect(tests).toHaveLength(16);
    expect(tests.every((test) => test.skipped === "disk")).toBe(true);
    fixture.restoreTests = { not: "a list" };
    writeChecks(JSON.stringify(fixture));
    expect(readBackupChecks(infra).restoreTests).toEqual([]);
  });

  it("writes restoreTests outliving the backups they tested and refuses a malformed one", async () => {
    const test = {
      at: T,
      backup: "deleted-backup",
      ok: true,
      durationMs: 5,
      skipped: null,
      message: null,
    };
    await updateBackupChecks(infra, (record) => {
      record.restoreTests = Array.from({ length: 18 }, () => ({ ...test }));
    });
    const written = JSON.parse(readFileSync(checksPath(), "utf8"));
    expect(written.restoreTests).toHaveLength(16);
    expect(written.restoreTests[0]).toEqual(test);
    await expect(
      updateBackupChecks(infra, (record) => {
        record.restoreTests = [{ ...test, message: "m".repeat(257) }];
      }),
    ).rejects.toThrow("Restore test record is malformed");
    expect(readBackupChecks(infra).restoreTests).toHaveLength(16);
  });

  it("discards an unreadable file or another version", () => {
    const empty = { version: 1, backups: {}, lastPrune: null, restoreTests: [] };
    writeChecks("{");
    expect(readBackupChecks(infra)).toEqual(empty);
    writeChecks(JSON.stringify({ version: 2, backups: {} }));
    expect(readBackupChecks(infra).backups).toEqual({});
    rmSync(checksPath());
    expect(readBackupChecks(infra)).toEqual(empty);
  });

  it("drops only a malformed entry and keeps the others", () => {
    const record = JSON.parse(readFixture("backup-checks-v1.json"));
    record.backups.broken = { components: "not a list", integrity: null, restoreTest: null };
    record.backups["has space"] = record.backups["2026-12-01T04-23-00Z"];
    writeChecks(JSON.stringify(record));
    expect(Object.keys(readBackupChecks(infra).backups)).toEqual(["2026-12-01T04-23-00Z"]);
  });

  it("reads a skip cause it does not know as other and drops only a malformed one", () => {
    const record = JSON.parse(readFixture("backup-checks-v1.json"));
    const name = "2026-12-01T04-23-00Z";
    record.backups[name].restoreTest.skipped = "busy";
    writeChecks(JSON.stringify(record));
    expect(readBackupChecks(infra).backups[name]?.restoreTest).toMatchObject({
      skipped: "other",
    });
    record.backups[name].restoreTest.skipped = 7;
    writeChecks(JSON.stringify(record));
    const entry = readBackupChecks(infra).backups[name];
    expect(entry?.integrity).toEqual({ at: "2026-12-01T04:30:00.000Z", ok: true });
    expect(entry?.restoreTest).toBeNull();
    expect(entry?.components).toEqual(record.backups[name].components);
    record.backups[name].restoreTest.skipped = null;
    record.backups[name].integrity = { at: "yesterday", ok: true };
    writeChecks(JSON.stringify(record));
    expect(readBackupChecks(infra).backups[name]).toMatchObject({
      integrity: null,
      restoreTest: { ok: true, skipped: null },
    });
  });

  it("drops only a prune problem it cannot hold and keeps the rest of the prune record", () => {
    const record = JSON.parse(readFixture("backup-checks-v1.json"));
    record.lastPrune.problems = ["kept-backup", "x".repeat(129), "", 7, "unlisted entry"];
    writeChecks(JSON.stringify(record));
    expect(readBackupChecks(infra).lastPrune).toEqual({
      at: "2026-12-02T04:00:00.000Z",
      ok: false,
      problems: ["kept-backup", "unlisted entry"],
    });
    record.lastPrune.problems = "not a list";
    writeChecks(JSON.stringify(record));
    expect(readBackupChecks(infra).lastPrune).toEqual({
      at: "2026-12-02T04:00:00.000Z",
      ok: false,
    });
    expect(Object.keys(readBackupChecks(infra).backups)).toEqual(["2026-12-01T04-23-00Z"]);
  });

  it("keeps checks across a manifest rewrite with an earlier expiry and drops them when a file changes", async () => {
    await updateBackupChecks(infra, (r) => {
      r.backups.b1 = {
        components: componentDigests(m),
        integrity: { at: T, ok: true },
        restoreTest: null,
      };
    });
    expect(checksFor(readBackupChecks(infra), { ...m, expiresAt: EARLIER })?.integrity).toEqual({
      at: T,
      ok: true,
    });
    expect(
      checksFor(readBackupChecks(infra), withComponentDigest(m, 0, "f".repeat(64))),
    ).toBeNull();
  });

  it("orders digests by componentOrder, so a release that does not know a kind computes the same list", () => {
    const later = parseBackupManifest(
      readFixtureJson("backup-manifest-format-1-later-release.json"),
      "x",
    );
    expect(componentDigests(later)).toHaveLength(later.componentOrder.length);
    expect(componentDigests(later)[1]).toBe(later.foreignComponents[0]?.sha256);
  });

  it("writes 0600 with only known fields and drops entries of deleted backups", async () => {
    const record = JSON.parse(readFixture("backup-checks-v1.json"));
    record.futureTop = 1;
    record.backups.b1 = { ...record.backups["2026-12-01T04-23-00Z"], futureEntry: true };
    writeChecks(JSON.stringify(record));
    await updateBackupChecks(infra, (r) => {
      r.lastPrune = { at: T, ok: true, problems: [] };
    });
    expect(statSync(checksPath()).mode & 0o777).toBe(0o600);
    const written = JSON.parse(readFileSync(checksPath(), "utf8"));
    expect(written).toEqual({
      version: 1,
      backups: {
        b1: {
          components: record.backups.b1.components,
          integrity: record.backups.b1.integrity,
          restoreTest: record.backups.b1.restoreTest,
        },
      },
      lastPrune: { at: T, ok: true, problems: [] },
      restoreTests: [],
    });
  });

  it("serializes concurrent updates", async () => {
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        updateBackupChecks(infra, (r) => {
          r.lastPrune = {
            at: T,
            ok: true,
            problems: [...(r.lastPrune?.problems ?? []), `p${i}`],
          };
        }),
      ),
    );
    expect(readBackupChecks(infra).lastPrune?.problems).toHaveLength(5);
  });

  it("keeps at most sixteen prune problems", async () => {
    await updateBackupChecks(infra, (r) => {
      r.lastPrune = {
        at: T,
        ok: false,
        problems: Array.from({ length: 20 }, (_, i) => `b${i}`),
      };
    });
    expect(readBackupChecks(infra).lastPrune?.problems).toHaveLength(16);
  });

  it("writes and reads back a record of 512 backups at every maximum within the read bound", async () => {
    const at = `2026-12-01T04:30:00.${"9".repeat(43)}Z`;
    expect(at).toHaveLength(64);
    const names = Array.from(
      { length: 512 },
      (_, i) => `${String(i).padStart(3, "0")}${"n".repeat(125)}`,
    );
    for (const name of names) mkdirSync(join(infra, "backups", name));
    const components = Array.from({ length: 1024 }, (_, i) =>
      createHash("sha256").update(String(i)).digest("hex"),
    );
    await updateBackupChecks(infra, (r) => {
      for (const name of names)
        r.backups[name] = {
          components,
          integrity: { at, ok: false },
          restoreTest: { at, ok: false, durationMs: Number.MAX_SAFE_INTEGER, skipped: "disk" },
        };
      r.lastPrune = {
        at,
        ok: false,
        problems: Array.from({ length: 16 }, (_, i) => `${i}`.padEnd(128, "p")),
      };
    });
    const size = statSync(checksPath()).size;
    expect(size).toBeGreaterThan(38_000_000);
    expect(size).toBeLessThanOrEqual(BACKUP_CHECKS_MAX_BYTES);
    const read = readBackupChecks(infra);
    expect(Object.keys(read.backups)).toHaveLength(512);
    expect(read.backups[names[511] as string]).toEqual({
      components,
      integrity: { at, ok: false },
      restoreTest: { at, ok: false, durationMs: Number.MAX_SAFE_INTEGER, skipped: "disk" },
    });
    expect(read.lastPrune?.problems).toHaveLength(16);
  });

  it("logs a record above the read bound, reads no checks from it and refuses to replace it", async () => {
    await updateBackupChecks(infra, (r) => {
      r.backups.b1 = {
        components: componentDigests(m),
        integrity: { at: T, ok: true },
        restoreTest: null,
      };
    });
    truncateSync(checksPath(), BACKUP_CHECKS_MAX_BYTES + 1);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(checksFor(readBackupChecks(infra), m)).toBeNull();
      expect(checksFor(readBackupChecks(infra), m)).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("The backup check record holds 67108865 bytes"),
      );
      await expect(
        updateBackupChecks(infra, (r) => {
          r.lastPrune = { at: T, ok: true };
        }),
      ).rejects.toThrow("every backup's integrity is unknown");
      expect(statSync(checksPath()).size).toBe(BACKUP_CHECKS_MAX_BYTES + 1);
    } finally {
      warn.mockRestore();
    }
  });
});
