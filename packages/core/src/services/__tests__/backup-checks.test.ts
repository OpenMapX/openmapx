import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BACKUP_CHECKS_FILE,
  checksFor,
  componentDigests,
  readBackupChecks,
  updateBackupChecks,
} from "../backup-checks";
import { type BackupManifest, parseBackupManifest } from "../backup-manifest";

// Frozen once released: agent N+1 must read the record agent N wrote. Never
// edit the fixture; a later release adds fields, which every reader ignores.
const PINNED_FIXTURE_DIGESTS = {
  "backup-checks-v1.json": "d86a19fe2034ba86185491ae842a452fcaf9ffd0149e7415b94f6fb29689b529",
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

  it("discards an unreadable file or another version", () => {
    writeChecks("{");
    expect(readBackupChecks(infra)).toEqual({ version: 1, backups: {}, lastPrune: null });
    writeChecks(JSON.stringify({ version: 2, backups: {} }));
    expect(readBackupChecks(infra).backups).toEqual({});
    rmSync(checksPath());
    expect(readBackupChecks(infra)).toEqual({ version: 1, backups: {}, lastPrune: null });
  });

  it("drops only a malformed entry and keeps the others", () => {
    const record = JSON.parse(readFixture("backup-checks-v1.json"));
    record.backups.broken = { components: "not a list", integrity: null, restoreTest: null };
    record.backups["has space"] = record.backups["2026-12-01T04-23-00Z"];
    writeChecks(JSON.stringify(record));
    expect(Object.keys(readBackupChecks(infra).backups)).toEqual(["2026-12-01T04-23-00Z"]);
  });

  it("drops only a restore test whose skip reason it does not know and keeps the integrity check", () => {
    const record = JSON.parse(readFixture("backup-checks-v1.json"));
    const name = "2026-12-01T04-23-00Z";
    record.backups[name].restoreTest.skipped = "busy";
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
});
