import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { backupPurposeOf } from "../backup-labels";
import {
  assertBackupManifestFits,
  BACKUP_MANIFEST_MAX_BYTES,
  type BackupComponent,
  type BackupManifest,
  backupOwnership,
  EXTENSION_STATE_FILE,
  fullRestoreRefusal,
  parseBackupManifest,
  RECOVERY_KIT_FILE,
  serializeBackupManifest,
  serializeRecordableBackupManifest,
} from "../backup-manifest";
import { findServiceManifestDirs } from "../manifest-discovery";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..", "..", "..");

// Frozen once released: every later release must read these manifests. A
// release that cannot parse them has broken manifest format 1.
const PINNED_FIXTURE_DIGESTS = {
  "backup-manifest-format-1.json":
    "b905ca66b5d09c367b9a3d89a57986387ed75c54eafe9ee6b8466764fbdb7a49",
  "backup-manifest-format-1-later-release.json":
    "85c6632adb648f04d6880bfc3da01cc2cc4aec5d87bb32ebff9b114f2ce18a2b",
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
  it("distinguishes a clone with the same keys from a rebuild or changed keys", () => {
    const instanceId = "11111111-1111-4111-8111-111111111111";
    const raw = { ...read("backup-manifest-format-1.json"), instanceId };
    const manifest = parseBackupManifest(raw, "host");
    expect(backupOwnership(manifest, instanceId, manifest.keys)).toEqual({
      foreign: false,
      incompatibleKeys: false,
    });
    expect(
      backupOwnership(manifest, "22222222-2222-4222-8222-222222222222", manifest.keys),
    ).toEqual({ foreign: true, incompatibleKeys: false });
    expect(
      backupOwnership(manifest, instanceId, { ...manifest.keys, secretsKey: "changed" }),
    ).toEqual({ foreign: false, incompatibleKeys: true });
    expect(backupOwnership(manifest, instanceId, null).incompatibleKeys).toBe(true);
    expect(() => parseBackupManifest({ ...raw, instanceId: "invalid" }, "host")).toThrow(
      /instance id/,
    );
  });

  it.each(["instance", "services"])("requires an instance UUID for %s backups", (scope) => {
    const raw = { ...read("backup-manifest-format-1.json"), scope, instanceId: undefined };
    expect(() => parseBackupManifest(raw, "host")).toThrow(/instance id/);
  });

  it("refuses incomplete instance backups and duplicate restore targets", () => {
    const manifest = parseBackupManifest(read("backup-manifest-format-1.json"), "fixture");
    for (const kind of ["database", "recovery-kit", "extension-state"]) {
      expect(
        fullRestoreRefusal({
          ...manifest,
          components: manifest.components.filter((c) => c.kind !== kind),
        }),
      ).toContain(kind);
    }
    expect(fullRestoreRefusal({ ...manifest, databaseMigration: null })).toContain("migration");
    for (const c of manifest.components) {
      expect(
        fullRestoreRefusal({
          ...manifest,
          components: [...manifest.components, { ...c, file: "other.dump" }],
        }),
      ).not.toBeNull();
      if (c.kind === "database")
        expect(
          fullRestoreRefusal({
            ...manifest,
            components: manifest.components.map((x) =>
              x === c ? { ...c, postgresDb: "other" } : x,
            ),
          }),
        ).toContain("database");
    }
  });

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

  it("refuses a manifest written before format 1 as an unsupported format", () => {
    const message =
      "Unsupported backup format in x: the backup was written before backup format 1; restore it with the release that wrote it";
    const {
      formatVersion: _version,
      components: _components,
      ...unversioned
    } = read("backup-manifest-format-1.json");
    expect(() => parseBackupManifest(unversioned, "x")).toThrow(message);
    // Junk without a version is malformed, not an earlier format.
    expect(() => parseBackupManifest({ wrong: true }, "x")).toThrow(
      "Malformed backup format version in x",
    );
    // The earlier layout listed each service's files, plain-SQL dumps among
    // them, and had no components, keys or expiry.
    expect(() =>
      parseBackupManifest(
        {
          formatVersion: 1,
          name: "old",
          createdAt: "2026-04-19T15:23:00.000Z",
          services: [
            {
              id: "postgis",
              version: "1",
              volumes: [{ name: "pgdata", file: "postgis__pgdata.sql.gz", mode: "pg_dump" }],
            },
          ],
        },
        "x",
      ),
    ).toThrow(message);
  });

  const LABELS = "Malformed backup labels in x";
  const KEYS = "Malformed backup key fingerprints in x";
  const SCOPE = "Malformed backup scope in x";
  const TIMESTAMPS = "Malformed backup timestamps in x";
  const IDENTITY = "Malformed backup identity in x";
  const RELEASE = "Malformed backup release in x";
  const MIGRATION = "Malformed backup database migration in x";

  it.each([
    ["a label key without a dot", { labels: { purpose: "manual" } }, LABELS],
    ["a label value with a newline", { labels: { "openmapx.job": "a\nb" } }, LABELS],
    ["a label value outside printable ASCII", { labels: { "openmapx.job": "café" } }, LABELS],
    [
      "33 labels",
      { labels: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`x.k${i}`, "v"])) },
      LABELS,
    ],
    ["missing labels", { labels: undefined }, LABELS],
    ["a missing keys object", { keys: undefined }, KEYS],
    [
      "a key fingerprint in upper case",
      { keys: { secretsKey: "A".repeat(64), erasureJournalKey: "b".repeat(64) } },
      KEYS,
    ],
    ["a missing erasure journal key fingerprint", { keys: { secretsKey: "a".repeat(64) } }, KEYS],
    ["a missing scope", { scope: undefined }, SCOPE],
    ["a scope outside its grammar", { scope: "Instance" }, SCOPE],
    ["a scope longer than 32 characters", { scope: `a${"b".repeat(32)}` }, SCOPE],
    ["a missing expiry", { expiresAt: undefined }, TIMESTAMPS],
    [
      "an expiry before creation",
      { expiresAt: "2026-11-30T04:23:00.000Z" },
      "Backup expiry is invalid in x",
    ],
    ["an unparseable creation time", { createdAt: "yesterday" }, TIMESTAMPS],
    ["a creation time of 1", { createdAt: "1", expiresAt: "1" }, TIMESTAMPS],
    ["a creation time in prose", { createdAt: "Dec 1 2026" }, TIMESTAMPS],
    ["a creation time with an offset", { createdAt: "2026-12-01T05:23:00.000+01:00" }, TIMESTAMPS],
    ["a creation time without seconds", { createdAt: "2026-12-01T04:23Z" }, TIMESTAMPS],
    [
      "a creation time on a day that does not exist",
      { createdAt: "2026-13-40T04:23:00Z" },
      TIMESTAMPS,
    ],
    ["a creation time on 30 February", { createdAt: "2026-02-30T00:00:00Z" }, TIMESTAMPS],
    ["a creation time at hour 24", { createdAt: "2026-12-01T24:00:00Z" }, TIMESTAMPS],
    ["a creation time at second 60", { createdAt: "2026-12-01T04:23:60.000Z" }, TIMESTAMPS],
    ["an expiry on 31 April", { expiresAt: "2027-04-31T00:00:00.000Z" }, TIMESTAMPS],
    ["an expiry of 1", { expiresAt: "1" }, TIMESTAMPS],
    ["an expiry in prose", { expiresAt: "Dec 31 2026" }, TIMESTAMPS],
    ["a name with a slash", { name: "a/b" }, IDENTITY],
    ["a name starting with a dot", { name: ".." }, IDENTITY],
    ["a name longer than 128 characters", { name: "a".repeat(129) }, IDENTITY],
    ["a missing release", { release: undefined }, RELEASE],
    [
      "a digest with a prefix",
      {
        release: {
          release: "v1.0.0",
          manifestDigest: `sha256:${"a".repeat(64)}`,
          ociDigest: "b".repeat(64),
        },
      },
      RELEASE,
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
      RELEASE,
    ],
    [
      "a release without its registry digest field",
      { release: { release: "v1.0.0", manifestDigest: "a".repeat(64) } },
      RELEASE,
    ],
    [
      "a release id outside its grammar",
      { release: { release: "-v1", manifestDigest: "a".repeat(64), ociDigest: null } },
      RELEASE,
    ],
    ["a missing database migration", { databaseMigration: undefined }, MIGRATION],
    [
      "a database migration with a bad tag",
      { databaseMigration: { tag: "baseline", when: 1 } },
      MIGRATION,
    ],
    ["a database migration at time zero", { databaseMigration: { tag: null, when: 0 } }, MIGRATION],
    ["missing services", { services: undefined }, "Malformed backup services in x"],
    [
      "257 services",
      {
        services: Array.from({ length: 257 }, (_, i) => ({ id: `s${i}`, version: "1" })),
      },
      "Malformed backup services in x",
    ],
    ["missing components", { components: undefined }, "Malformed backup components in x"],
    [
      "1025 components",
      {
        components: Array.from({ length: 1025 }, (_, i) => ({
          kind: "search-index",
          file: `c${i}.bin`,
          sizeBytes: 1,
          sha256: "a".repeat(64),
        })),
      },
      "Malformed backup components in x",
    ],
    [
      "a duplicate service",
      {
        services: [
          { id: "postgis", version: "1.0.0" },
          { id: "postgis", version: "1.0.0" },
          { id: "traefik", version: "1.0.0" },
        ],
      },
      "Duplicate service id in x: postgis",
    ],
    [
      "a service id outside its grammar",
      {
        services: [
          { id: "PostGIS", version: "1" },
          { id: "traefik", version: "1" },
        ],
      },
      "Invalid service id in x",
    ],
    [
      "an empty service version",
      {
        services: [
          { id: "postgis", version: "" },
          { id: "traefik", version: "1" },
        ],
      },
      "Invalid service version in x: postgis",
    ],
    [
      "a service version of 257 characters",
      {
        services: [
          { id: "postgis", version: "1".repeat(257) },
          { id: "traefik", version: "1" },
        ],
      },
      "Invalid service version in x: postgis",
    ],
    [
      "a component of a service the manifest does not list",
      { services: [{ id: "postgis", version: "1.0.0" }] },
      "Component traefik__openmapx-traefik-acme.tar.gz names a service the backup does not list in x",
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
      "Invalid backup file in x",
    ],
  ])("refuses %s", (_name, change, expected) => {
    expect(() =>
      parseBackupManifest({ ...read("backup-manifest-format-1.json"), ...change }, "x"),
    ).toThrow(expected);
  });

  const DIGEST = "Invalid backup digest in x";
  const SIZE = "Invalid backup size in x";
  const JOURNAL = "Malformed recovery kit journal in x";
  const EXTENSION_VERSION = "Invalid extension version in x: a";
  const KIND = "Invalid component kind in x";

  it.each([
    ["a component without a digest", 0, { sha256: undefined }, DIGEST],
    ["a component with a short digest", 1, { sha256: "a".repeat(63) }, DIGEST],
    ["a negative size", 0, { sizeBytes: -1 }, SIZE],
    ["a fractional size", 0, { sizeBytes: 1.5 }, SIZE],
    ["a size beyond a safe integer", 0, { sizeBytes: 2 ** 53 }, SIZE],
    [
      "a component file named like the manifest",
      1,
      { kind: "search-index", file: "manifest.json" },
      "Invalid backup file in x",
    ],
    [
      "a component file longer than 255 characters",
      1,
      { file: `${"a".repeat(250)}.tar.gz` },
      "Invalid backup file in x",
    ],
    [
      "a database file without the dump suffix",
      0,
      { file: "postgis__openmapx-pgdata.sql" },
      "A database file must end in .dump in x",
    ],
    [
      "a volume file without the tar.gz suffix",
      1,
      { file: "traefik__acme.tar" },
      "A volume file must end in .tar.gz in x",
    ],
    [
      "a database without its postgres user",
      0,
      { postgresUser: undefined },
      "Invalid postgres user in x",
    ],
    [
      "a database with an unsafe postgres database",
      0,
      { postgresDb: "openmapx; drop" },
      "Invalid postgres database in x",
    ],
    ["a database volume outside its grammar", 0, { volume: "a/b" }, "Invalid volume name in x"],
    [
      "a volume without its resolved name",
      1,
      { resolvedName: undefined },
      "Invalid docker volume name in x",
    ],
    [
      "a volume whose resolved name is a path",
      1,
      { resolvedName: "/etc" },
      "Invalid docker volume name in x",
    ],
    [
      "a recovery kit under another file name",
      2,
      { file: "kit.tar" },
      "The recovery kit must be recovery-kit.tar in x",
    ],
    ["a recovery kit without its journal", 2, { journal: undefined }, JOURNAL],
    [
      "a recovery kit journal with an unparseable start",
      2,
      { journal: { coverageStartedAt: "x", requests: 1 } },
      JOURNAL,
    ],
    [
      "a recovery kit journal starting at 1",
      2,
      { journal: { coverageStartedAt: "1", requests: 1 } },
      JOURNAL,
    ],
    [
      "a recovery kit journal starting in prose",
      2,
      { journal: { coverageStartedAt: "Dec 1 2026", requests: 1 } },
      JOURNAL,
    ],
    [
      "a recovery kit journal starting on 29 February of a common year",
      2,
      { journal: { coverageStartedAt: "2026-02-29T00:00:00.000Z", requests: 1 } },
      JOURNAL,
    ],
    [
      "a recovery kit journal with negative requests",
      2,
      { journal: { coverageStartedAt: "2026-10-01T00:00:00.000Z", requests: -1 } },
      JOURNAL,
    ],
    [
      "extension state under another file name",
      3,
      { file: "extensions.tar.gz" },
      "The extension state must be extension-state.tar.gz in x",
    ],
    [
      "extension state with a bad extension id",
      3,
      { extensions: [{ id: "Open", version: "1" }] },
      "Invalid extension id in x",
    ],
    [
      "extension state with a version of 257 characters",
      3,
      { extensions: [{ id: "a", version: "1".repeat(257) }] },
      EXTENSION_VERSION,
    ],
    [
      "extension state with a non-ASCII version",
      3,
      { extensions: [{ id: "a", version: "1.0é" }] },
      EXTENSION_VERSION,
    ],
    [
      "extension state with an empty version",
      3,
      { extensions: [{ id: "a", version: "" }] },
      EXTENSION_VERSION,
    ],
    [
      "extension state listing an extension twice",
      3,
      {
        extensions: [
          { id: "a", version: "1.0.0" },
          { id: "a", version: "2.0.0" },
        ],
      },
      "Duplicate extension id in x: a",
    ],
    [
      "extension state with 513 extensions",
      3,
      { extensions: Array.from({ length: 513 }, (_, i) => ({ id: `e${i}`, version: "1" })) },
      "Malformed extension list in x",
    ],
    ["a kind outside its grammar", 1, { kind: "Volume" }, KIND],
    ["a kind that is not a string", 1, { kind: 3 }, KIND],
  ])("refuses %s", (_name, index, change, expected) => {
    expect(() => parseBackupManifest(withComponent(index, change), "x")).toThrow(expected);
  });

  it("refuses a duplicate component file", () => {
    const components = fixtureComponents();
    components.push({ ...components[1], kind: "search-index" });
    expect(() =>
      parseBackupManifest({ ...read("backup-manifest-format-1.json"), components }, "x"),
    ).toThrow("Duplicate backup file in x");
  });

  it("refuses a second recovery kit or extension state, whose file names are fixed", () => {
    for (const index of [2, 3]) {
      const components = fixtureComponents();
      components.push({ ...components[index] });
      expect(() =>
        parseBackupManifest({ ...read("backup-manifest-format-1.json"), components }, "x"),
      ).toThrow("Duplicate backup file in x");
    }
  });

  it("accepts timestamps in UTC with or without milliseconds", () => {
    const manifest = parseBackupManifest(
      {
        ...read("backup-manifest-format-1.json"),
        createdAt: "2026-12-01T04:23:00Z",
        expiresAt: "2026-12-31T04:23:00.5Z",
      },
      "x",
    );
    expect(manifest.createdAt).toBe("2026-12-01T04:23:00Z");
  });

  it("accepts 29 February of a leap year and a two-digit fraction", () => {
    const manifest = parseBackupManifest(
      {
        ...read("backup-manifest-format-1.json"),
        createdAt: "2028-02-29T23:59:59.25Z",
        expiresAt: "2028-03-31T00:00:00Z",
      },
      "x",
    );
    expect(manifest.createdAt).toBe("2028-02-29T23:59:59.25Z");
  });

  it("accepts an extension version of 256 characters and 512 extensions", () => {
    const longVersion = `1.0.0-${"a".repeat(250)}`;
    expect(longVersion).toHaveLength(256);
    const long = parseBackupManifest(
      withComponent(3, { extensions: [{ id: "a", version: longVersion }] }),
      "x",
    );
    expect(long.components[3]).toMatchObject({ extensions: [{ id: "a", version: longVersion }] });
    const many = parseBackupManifest(
      withComponent(3, {
        extensions: Array.from({ length: 512 }, (_, i) => ({ id: `e${i}`, version: "1" })),
      }),
      "x",
    );
    expect(many.components[3]).toMatchObject({ extensions: expect.any(Array) });
  });

  it("accepts every built-in service version", () => {
    const services = findServiceManifestDirs(join(REPO_ROOT, "services")).map((directory) => {
      const manifest = JSON.parse(readFileSync(join(directory, "service.json"), "utf8")) as {
        id: string;
        version: string;
      };
      return { id: manifest.id, version: manifest.version };
    });
    expect(services.length).toBeGreaterThan(0);
    const manifest = parseBackupManifest(
      { ...read("backup-manifest-format-1.json"), services, components: [] },
      "built-in services",
    );
    expect(manifest.services).toEqual(services);
  });

  it("ignores fields it does not know inside keys, the journal and extension entries", () => {
    const raw = withComponent(2, {
      journal: { coverageStartedAt: "2026-10-01T00:00:00.000Z", requests: 4, rotated: true },
    });
    raw.components[3] = {
      ...raw.components[3],
      extensions: [{ id: "openconditions", version: "0.9.0", channel: "stable" }],
    };
    const manifest = parseBackupManifest(
      {
        ...raw,
        keys: {
          secretsKey: "a".repeat(64),
          erasureJournalKey: "b".repeat(64),
          offlinePackageKey: "c".repeat(64),
        },
      },
      "x",
    );
    expect(manifest.keys).toEqual({
      secretsKey: "a".repeat(64),
      erasureJournalKey: "b".repeat(64),
    });
    expect(manifest.components[2]).toMatchObject({
      journal: { coverageStartedAt: "2026-10-01T00:00:00.000Z", requests: 4 },
    });
    expect((manifest.components[2] as { journal: object }).journal).not.toHaveProperty("rotated");
    expect((manifest.components[3] as { extensions: object[] }).extensions).toEqual([
      { id: "openconditions", version: "0.9.0" },
    ]);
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
      "instanceId",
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
    expect(() => serializeBackupManifest(tooLong)).toThrow(
      "Malformed backup identity in backup manifest",
    );
    const components = built().components.map((c) =>
      c.kind === "extension-state"
        ? { ...c, extensions: [{ id: "a", version: "v".repeat(257) }] }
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
    expect(() => serializeBackupManifest(later)).toThrow(
      "Refusing to write a component of a kind this release does not know",
    );
  });

  it("refuses a component whose kind it does not know even when typed as a known one", () => {
    const tiles = {
      kind: "tiles",
      file: "tiles.bin",
      sizeBytes: 1,
      sha256: "a".repeat(64),
    } as unknown as BackupComponent;
    const manifest = { ...built(), components: [...built().components, tiles] };
    expect(() => serializeBackupManifest(manifest)).toThrow(
      `Malformed component entry in backup manifest ${manifest.name}`,
    );
  });
});

describe("the manifest byte bound", () => {
  const base = (): BackupManifest =>
    parseBackupManifest(read("backup-manifest-format-1.json"), "fixture");
  // 1,023 volumes with long names and 512 extensions with long versions: every
  // field within its own bound, the whole above 1 MiB.
  const oversized = (): BackupManifest => {
    const volumes: BackupComponent[] = Array.from({ length: 1023 }, (_, index) => {
      const volume = `v${String(index).padStart(4, "0")}-${"x".repeat(230)}`;
      return {
        kind: "volume",
        service: "traefik",
        volume,
        resolvedName: `openmapx_${volume}`,
        file: `traefik__${volume}.tar.gz`,
        sizeBytes: Number.MAX_SAFE_INTEGER,
        sha256: "f".repeat(64),
      };
    });
    const extensions = Array.from({ length: 512 }, (_, index) => ({
      id: `extension-${index}`,
      version: "v".repeat(256),
    }));
    const state: BackupComponent = {
      kind: "extension-state",
      file: EXTENSION_STATE_FILE,
      sizeBytes: Number.MAX_SAFE_INTEGER,
      sha256: "f".repeat(64),
      extensions,
    };
    const components = [...volumes, state];
    return { ...base(), components, componentOrder: components.map((c) => c.file) };
  };

  it("is 1 MiB, the bound every reader of manifest.json applies", () => {
    expect(BACKUP_MANIFEST_MAX_BYTES).toBe(1024 * 1024);
  });

  it("refuses to write a manifest above it, naming both sizes", () => {
    expect(() => serializeBackupManifest(oversized())).toThrow(
      /^The backup manifest would take \d+ bytes; a backup manifest holds at most 1048576 bytes$/,
    );
  });

  it("refuses a planned manifest above it without validating its components", () => {
    expect(() => assertBackupManifestFits(oversized())).toThrow(
      "a backup manifest holds at most 1048576 bytes",
    );
    expect(() => assertBackupManifestFits(base())).not.toThrow();
  });
});

describe("serializeRecordableBackupManifest", () => {
  const skeleton = (): BackupManifest => ({
    ...parseBackupManifest(read("backup-manifest-format-1.json"), "fixture"),
    components: [],
    componentOrder: [],
  });

  it("serializes a manifest without components as serializeBackupManifest does", () => {
    expect(serializeRecordableBackupManifest(skeleton())).toBe(serializeBackupManifest(skeleton()));
  });

  it("names the service and the version it cannot record", () => {
    const [first] = skeleton().services;
    if (!first) throw Error("The fixture lists no service");
    expect(() =>
      serializeRecordableBackupManifest({
        ...skeleton(),
        services: [{ id: first.id, version: "2.0.0-β" }],
      }),
    ).toThrow(
      `Service ${first.id} has the version "2.0.0-β" (7 characters), which this backup format cannot record`,
    );
  });

  it("names the migration tag it cannot record", () => {
    expect(() =>
      serializeRecordableBackupManifest({
        ...skeleton(),
        databaseMigration: { tag: "0001_Add-Column", when: 1 },
      }),
    ).toThrow(
      `The API database's newest migration has the tag "0001_Add-Column" (15 characters), which this backup format cannot record`,
    );
  });
});
