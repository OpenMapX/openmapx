import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { backupPurposeOf } from "../backup-labels";
import {
  type BackupManifest,
  EXTENSION_STATE_FILE,
  fullRestoreRefusal,
  parseBackupManifest,
  RECOVERY_KIT_FILE,
  serializeBackupManifest,
} from "../backup-manifest";

// Frozen once released: every later release must read these manifests. A
// release that cannot parse them has broken manifest format 1.
const PINNED_FIXTURE_DIGESTS = {
  "backup-manifest-format-1.json":
    "9b0c2677831f200ad32f0971e0931afbc5e42f17806a8e0759091fcdeb9d15c8",
  "backup-manifest-format-1-later-release.json":
    "c2dd3d683d98b0716d692642608b2d78b4c1e60f5d115547902d1a94625f7684",
} as const;

const rawFixture = (name: keyof typeof PINNED_FIXTURE_DIGESTS) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const read = (name: keyof typeof PINNED_FIXTURE_DIGESTS) =>
  JSON.parse(rawFixture(name).toString("utf8")) as Record<string, unknown>;
const fixtureComponents = () =>
  read("backup-manifest-format-1.json").components as Array<Record<string, unknown>>;
const withComponent = (index: number, change: Record<string, unknown>) => {
  const components = fixtureComponents();
  components[index] = { ...components[index], ...change };
  return { ...read("backup-manifest-format-1.json"), components };
};

describe("backup manifest format 1", () => {
  it("keeps the committed fixtures byte for byte", () => {
    for (const [name, digest] of Object.entries(PINNED_FIXTURE_DIGESTS)) {
      const bytes = rawFixture(name as keyof typeof PINNED_FIXTURE_DIGESTS);
      expect(createHash("sha256").update(bytes).digest("hex"), name).toBe(digest);
    }
  });

  it("parses the committed format 1 fixture, which every later release must read", () => {
    const manifest = parseBackupManifest(read("backup-manifest-format-1.json"), "fixture");
    expect(manifest.formatVersion).toBe(1);
    expect(manifest.scope).toBe("instance");
    expect(manifest.components.map((c) => c.kind)).toEqual([
      "database",
      "volume",
      "recovery-kit",
      "extension-state",
    ]);
    expect(manifest.keys.secretsKey).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.keys.erasureJournalKey).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.release?.manifestDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.release?.ociDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.databaseMigration).toEqual({ tag: "0000_baseline", when: 1795143600000 });
    expect(manifest.services).toEqual([
      { id: "postgis", version: "1.0.0" },
      { id: "traefik", version: "1.0.0" },
    ]);
    expect(manifest.components[0]).toEqual({
      kind: "database",
      service: "postgis",
      volume: "openmapx-pgdata",
      file: "postgis__openmapx-pgdata.dump",
      sizeBytes: 48213377,
      sha256: "df39f24bc8a5bb1dcc7caf277773da9e1fb8f66c3bfc8f979c13a8c8d4af4bda",
      postgresUser: "postgres",
      postgresDb: "openmapx",
    });
    expect(manifest.components[2]).toMatchObject({
      file: RECOVERY_KIT_FILE,
      journal: { coverageStartedAt: "2026-10-01T00:00:00.000Z", requests: 4 },
    });
    expect(manifest.components[3]).toMatchObject({
      file: EXTENSION_STATE_FILE,
      extensions: [{ id: "openconditions", version: "0.9.0" }],
    });
    expect(manifest.foreignComponents).toEqual([]);
    expect(manifest.componentOrder).toEqual(manifest.components.map((c) => c.file));
    expect(fullRestoreRefusal(manifest)).toBeNull();
  });

  it("parses a pre-update manifest with every reserved label", () => {
    const manifest = parseBackupManifest(read("backup-manifest-format-1.json"), "fixture");
    expect(manifest.labels["openmapx.targetRelease"]).toBe("v1.1.0");
    expect(manifest.labels["openmapx.generation"]).toMatch(/^cfg1_[A-Za-z0-9_-]{43}$/);
    expect(manifest.labels["openmapx.job"]).toBe("0193a8f2-7c4e-7d21-9b3f-5e8a1c2d4f60");
    expect(manifest.labels["openmapx.extension"]).toBe("openconditions");
    expect(backupPurposeOf(manifest.labels)).toBe("pre-update");
  });

  it("ignores fields and labels it does not know and keeps an unknown component kind aside, in order", () => {
    const manifest = parseBackupManifest(
      read("backup-manifest-format-1-later-release.json"),
      "fixture",
    );
    expect(manifest).not.toHaveProperty("encryptionHints");
    expect(manifest.release).not.toHaveProperty("channel");
    expect(manifest.services[0]).toEqual({ id: "postgis", version: "1.2.0" });
    expect(manifest.components[0]).not.toHaveProperty("compressionLevel");
    expect(manifest.labels["org.example.note"]).toBe("kept");
    expect(backupPurposeOf(manifest.labels)).toBe("scheduled");
    expect(manifest.components.map((c) => c.kind)).toEqual(["database", "volume"]);
    expect(manifest.foreignComponents).toEqual([
      expect.objectContaining({ kind: "search-index", file: "search-index.bin" }),
    ]);
    expect(manifest.foreignComponents[0]).not.toHaveProperty("shards");
    expect(manifest.componentOrder).toEqual([
      "postgis__openmapx-pgdata.dump",
      "search-index.bin",
      "traefik__openmapx-traefik-acme.tar.gz",
    ]);
    expect(fullRestoreRefusal(manifest)).toBe(
      "This backup contains components of a kind this release does not know: search-index",
    );
  });

  it("refuses a higher format version with the release hint", () => {
    expect(() =>
      parseBackupManifest({ ...read("backup-manifest-format-1.json"), formatVersion: 2 }, "x"),
    ).toThrow(
      "This backup was written by a newer release (format 2); restore it with that release",
    );
  });

  it.each([
    ["format version 0", { formatVersion: 0 }],
    ["a format version string", { formatVersion: "1" }],
    ["a missing format version", { formatVersion: undefined }],
  ])("refuses %s as malformed", (_name, change) => {
    expect(() =>
      parseBackupManifest({ ...read("backup-manifest-format-1.json"), ...change }, "x"),
    ).toThrow("Malformed backup format version in x");
  });

  it.each([
    ["a label key without a dot", { labels: { purpose: "manual" } }],
    ["a label value with a newline", { labels: { "openmapx.job": "a\nb" } }],
    ["a label value outside printable ASCII", { labels: { "openmapx.job": "café" } }],
    [
      "33 labels",
      { labels: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`x.k${i}`, "v"])) },
    ],
    ["missing labels", { labels: undefined }],
    ["a missing keys object", { keys: undefined }],
    [
      "a key fingerprint in upper case",
      { keys: { secretsKey: "A".repeat(64), erasureJournalKey: "b".repeat(64) } },
    ],
    ["a missing erasure journal key fingerprint", { keys: { secretsKey: "a".repeat(64) } }],
    ["a missing scope", { scope: undefined }],
    ["a scope outside its grammar", { scope: "Instance" }],
    ["a scope longer than 32 characters", { scope: `a${"b".repeat(32)}` }],
    ["a missing expiry", { expiresAt: undefined }],
    ["an expiry before creation", { expiresAt: "2026-11-30T04:23:00.000Z" }],
    ["an unparseable creation time", { createdAt: "yesterday" }],
    ["a name with a slash", { name: "a/b" }],
    ["a name starting with a dot", { name: ".." }],
    ["a name longer than 128 characters", { name: "a".repeat(129) }],
    ["a missing release", { release: undefined }],
    [
      "a digest with a prefix",
      {
        release: {
          release: "v1.0.0",
          manifestDigest: `sha256:${"a".repeat(64)}`,
          ociDigest: "b".repeat(64),
        },
      },
    ],
    [
      "a registry digest with a prefix",
      {
        release: {
          release: "v1.0.0",
          manifestDigest: "a".repeat(64),
          ociDigest: `sha256:${"b".repeat(64)}`,
        },
      },
    ],
    [
      "a release without its registry digest field",
      { release: { release: "v1.0.0", manifestDigest: "a".repeat(64) } },
    ],
    [
      "a release id outside its grammar",
      { release: { release: "-v1", manifestDigest: "a".repeat(64), ociDigest: null } },
    ],
    ["a missing database migration", { databaseMigration: undefined }],
    ["a database migration with a bad tag", { databaseMigration: { tag: "baseline", when: 1 } }],
    ["a database migration at time zero", { databaseMigration: { tag: null, when: 0 } }],
    ["missing services", { services: undefined }],
    ["missing components", { components: undefined }],
    [
      "a duplicate service",
      {
        services: [
          { id: "postgis", version: "1.0.0" },
          { id: "postgis", version: "1.0.0" },
          { id: "traefik", version: "1.0.0" },
        ],
      },
    ],
    [
      "a service id outside its grammar",
      {
        services: [
          { id: "PostGIS", version: "1" },
          { id: "traefik", version: "1" },
        ],
      },
    ],
    [
      "an empty service version",
      {
        services: [
          { id: "postgis", version: "" },
          { id: "traefik", version: "1" },
        ],
      },
    ],
    [
      "a component of a service the manifest does not list",
      { services: [{ id: "postgis", version: "1.0.0" }] },
    ],
    [
      "a component file with a slash",
      {
        components: [
          {
            kind: "volume",
            service: "traefik",
            volume: "v",
            resolvedName: "v",
            file: "../x",
            sizeBytes: 1,
            sha256: "a".repeat(64),
          },
        ],
      },
    ],
  ])("refuses %s", (_name, change) => {
    expect(() =>
      parseBackupManifest({ ...read("backup-manifest-format-1.json"), ...change }, "x"),
    ).toThrow();
  });

  it.each([
    ["a component without a digest", 0, { sha256: undefined }],
    ["a component with a short digest", 1, { sha256: "a".repeat(63) }],
    ["a negative size", 0, { sizeBytes: -1 }],
    ["a fractional size", 0, { sizeBytes: 1.5 }],
    ["a size beyond a safe integer", 0, { sizeBytes: 2 ** 53 }],
    [
      "a component file named like the manifest",
      1,
      { kind: "search-index", file: "manifest.json" },
    ],
    ["a component file longer than 255 characters", 1, { file: `${"a".repeat(250)}.tar.gz` }],
    ["a database file without the dump suffix", 0, { file: "postgis__openmapx-pgdata.sql" }],
    ["a volume file without the tar.gz suffix", 1, { file: "traefik__acme.tar" }],
    ["a database without its postgres user", 0, { postgresUser: undefined }],
    ["a database with an unsafe postgres database", 0, { postgresDb: "openmapx; drop" }],
    ["a database volume outside its grammar", 0, { volume: "a/b" }],
    ["a volume without its resolved name", 1, { resolvedName: undefined }],
    ["a volume whose resolved name is a path", 1, { resolvedName: "/etc" }],
    ["a recovery kit under another file name", 2, { file: "kit.tar" }],
    ["a recovery kit without its journal", 2, { journal: undefined }],
    [
      "a recovery kit journal with an unparseable start",
      2,
      { journal: { coverageStartedAt: "x", requests: 1 } },
    ],
    [
      "a recovery kit journal with negative requests",
      2,
      { journal: { coverageStartedAt: "2026-10-01T00:00:00.000Z", requests: -1 } },
    ],
    ["extension state under another file name", 3, { file: "extensions.tar.gz" }],
    ["extension state with a bad extension id", 3, { extensions: [{ id: "Open", version: "1" }] }],
    [
      "extension state with a version of 65 characters",
      3,
      { extensions: [{ id: "a", version: "1".repeat(65) }] },
    ],
    ["extension state with a non-ASCII version", 3, { extensions: [{ id: "a", version: "1.0é" }] }],
    ["extension state with an empty version", 3, { extensions: [{ id: "a", version: "" }] }],
    ["a kind outside its grammar", 1, { kind: "Volume" }],
    ["a kind that is not a string", 1, { kind: 3 }],
  ])("refuses %s", (_name, index, change) => {
    expect(() => parseBackupManifest(withComponent(index, change), "x")).toThrow();
  });

  it("refuses a duplicate component file", () => {
    const components = fixtureComponents();
    components.push({ ...components[1], kind: "search-index" });
    expect(() =>
      parseBackupManifest({ ...read("backup-manifest-format-1.json"), components }, "x"),
    ).toThrow("Duplicate backup file in x");
  });

  it("refuses a second recovery kit or extension state", () => {
    for (const index of [2, 3]) {
      const components = fixtureComponents();
      components.push({ ...components[index] });
      expect(() =>
        parseBackupManifest({ ...read("backup-manifest-format-1.json"), components }, "x"),
      ).toThrow();
    }
  });

  it("refuses a manifest that is not an object", () => {
    for (const value of [null, [], "manifest", 1]) {
      expect(() => parseBackupManifest(value, "x")).toThrow("Malformed backup manifest in x");
    }
  });

  it("accepts a release whose registry digest is null", () => {
    const manifest = parseBackupManifest(
      {
        ...read("backup-manifest-format-1.json"),
        release: { release: "v1.0.0", manifestDigest: "a".repeat(64), ociDigest: null },
      },
      "x",
    );
    expect(manifest.release?.ociDigest).toBeNull();
  });

  it("accepts a local release, a database migration without a tag and a services-scope backup", () => {
    const manifest = parseBackupManifest(
      {
        ...read("backup-manifest-format-1.json"),
        scope: "services",
        release: null,
        databaseMigration: { tag: null, when: 1795143600000, applied: true },
        services: [{ id: "postgis", version: "1.0.0" }],
        components: fixtureComponents().slice(0, 1),
      },
      "x",
    );
    expect(manifest.release).toBeNull();
    expect(manifest.databaseMigration).toEqual({ tag: null, when: 1795143600000 });
    expect(manifest.scope).toBe("services");
    expect(fullRestoreRefusal(manifest)).toBeNull();
  });

  it("names an unknown scope but still parses", () => {
    const manifest = parseBackupManifest(
      { ...read("backup-manifest-format-1.json"), scope: "partial" },
      "x",
    );
    expect(manifest.scope).toBe("partial");
    expect(manifest.components).toHaveLength(4);
    expect(fullRestoreRefusal(manifest)).toBe("This backup has an unknown scope: partial");
  });

  it("names every unknown kind once, in manifest order", () => {
    const components = fixtureComponents();
    const foreign = (kind: string, file: string) => ({
      kind,
      file,
      sizeBytes: 1,
      sha256: "e".repeat(64),
    });
    components.splice(1, 0, foreign("search-index", "a.bin"), foreign("tiles", "b.bin"));
    components.push(foreign("search-index", "c.bin"));
    const manifest = parseBackupManifest(
      { ...read("backup-manifest-format-1.json"), components },
      "x",
    );
    expect(fullRestoreRefusal(manifest)).toBe(
      "This backup contains components of a kind this release does not know: search-index, tiles",
    );
  });

  it("keeps labels apart from the raw input", () => {
    const raw = read("backup-manifest-format-1.json");
    const manifest = parseBackupManifest(raw, "x");
    (raw.labels as Record<string, string>)["openmapx.purpose"] = "manual";
    expect(manifest.labels["openmapx.purpose"]).toBe("pre-update");
  });
});

describe("serializeBackupManifest", () => {
  const built = (): BackupManifest =>
    parseBackupManifest(read("backup-manifest-format-1.json"), "fixture");

  it("writes two-space JSON with a trailing newline that parses back to the same manifest", () => {
    const text = serializeBackupManifest(built());
    expect(text.endsWith("}\n")).toBe(true);
    expect(text).toContain('\n  "formatVersion": 1,\n');
    expect(parseBackupManifest(JSON.parse(text), "written")).toEqual(built());
  });

  it("writes only the fields of format 1, in their documented order", () => {
    const manifest = {
      ...built(),
      extra: "dropped",
      components: built().components.map((c) => ({ ...c, extra: "dropped" })),
    } as BackupManifest;
    const written = JSON.parse(serializeBackupManifest(manifest)) as Record<string, unknown>;
    expect(Object.keys(written)).toEqual([
      "formatVersion",
      "name",
      "createdAt",
      "expiresAt",
      "scope",
      "labels",
      "release",
      "databaseMigration",
      "keys",
      "services",
      "components",
    ]);
    expect(JSON.stringify(written)).not.toContain("dropped");
  });

  it("refuses to write what no reader would accept", () => {
    const tooLong = { ...built(), name: "a".repeat(129) };
    expect(() => serializeBackupManifest(tooLong)).toThrow();
    const components = built().components.map((c) =>
      c.kind === "extension-state"
        ? { ...c, extensions: [{ id: "a", version: "v".repeat(65) }] }
        : c,
    );
    expect(() => serializeBackupManifest({ ...built(), components })).toThrow(
      "Invalid extension version",
    );
  });

  it("refuses to write an unknown scope or a component kind it does not know", () => {
    expect(() => serializeBackupManifest({ ...built(), scope: "partial" })).toThrow(
      "unknown scope",
    );
    const later = parseBackupManifest(
      read("backup-manifest-format-1-later-release.json"),
      "fixture",
    );
    expect(() => serializeBackupManifest(later)).toThrow("does not know");
  });
});
