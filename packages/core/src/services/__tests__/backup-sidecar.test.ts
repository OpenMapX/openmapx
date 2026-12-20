import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BACKUP_SIDECAR_FORMAT,
  type BackupSidecar,
  backupManifestBinding,
  backupManifestWithoutExpirySha256,
  buildBackupSidecar,
  objectInstance,
  parseBackupSidecar,
  parseBackupSidecarObject,
  payloadObjectName,
  sidecarObjectName,
  TARGET_OBJECT_NAME_PATTERN,
} from "../backup-sidecar";

// Frozen once released: every later release, and every operator's script,
// must read this sidecar. Never edit the fixture; a later release adds fields
// in place, which this reader ignores.
const PINNED_FIXTURE_DIGESTS = {
  "backup-sidecar-v1.json": "316557b665f8cd402a44fb5c9df5e2180f199ff88c28678fbf1db12fd400b54d",
} as const;

const rawFixture = (name: keyof typeof PINNED_FIXTURE_DIGESTS) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const readFixture = (name: keyof typeof PINNED_FIXTURE_DIGESTS) =>
  JSON.parse(rawFixture(name).toString("utf8")) as Record<string, unknown>;
const fixture = () => readFixture("backup-sidecar-v1.json");

const FIXTURE_INSTANCE = "4c1f3a52-8d0e-4b7a-9e21-6f5d8c3b2a10";
const FIXTURE_NAME = "pre-update-0193a8f2-7c4e-7d21-9b3f-5e8a1c2d4f60";
const FIXTURE_CREATED_AT = "2026-12-01T04:23:00.000Z";
const FIXTURE_EXPIRES_AT = "2026-12-31T04:23:00.000Z";
const ID = "0f6b1c9e-3a2d-4e5f-8a7b-1c2d3e4f5a6b";
const SHA = "a".repeat(64);

const sidecar = (parsed: ReturnType<typeof parseBackupSidecar>): BackupSidecar => {
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.sidecar;
};

describe("backup sidecar", () => {
  it("keeps the committed fixture unchanged", () => {
    for (const [name, digest] of Object.entries(PINNED_FIXTURE_DIGESTS))
      expect(
        createHash("sha256")
          .update(rawFixture(name as keyof typeof PINNED_FIXTURE_DIGESTS))
          .digest("hex"),
      ).toBe(digest);
  });

  it("parses the committed version 1 sidecar, which every later release must read", () => {
    const parsed = parseBackupSidecar(fixture());
    expect(parsed.ok && parsed.sidecar.payload).toMatchObject({
      encrypted: true,
      recipients: [expect.stringMatching(/^age1/)],
    });
    expect(parsed.ok && parsed.sidecar.labels["openmapx.targetRelease"]).toBe("v1.1.0");
    expect(sidecar(parsed)).toEqual(fixture());
    const manifest = JSON.parse(
      readFileSync(
        new URL("./fixtures/portable/fixture-backup/manifest.json", import.meta.url),
        "utf8",
      ),
    );
    expect(sidecar(parsed).manifestBindingSha256).toBe(
      backupManifestBinding(sidecar(parsed), backupManifestWithoutExpirySha256(manifest)),
    );
  });

  it("compares all parsed manifest fields except the top-level expiry", () => {
    const raw = JSON.parse(
      readFileSync(new URL("./fixtures/backup-manifest-format-1.json", import.meta.url), "utf8"),
    );
    const digest = backupManifestWithoutExpirySha256(raw);
    expect(
      backupManifestWithoutExpirySha256(Object.fromEntries(Object.entries(raw).reverse())),
    ).toBe(digest);
    expect(
      backupManifestWithoutExpirySha256({ ...raw, expiresAt: "2027-01-01T00:00:00.000Z" }),
    ).toBe(digest);
    for (const change of [
      { createdAt: "2026-12-03T00:00:00.000Z" },
      { components: raw.components.slice(1) },
      {
        components: [{ ...raw.components[0], sha256: "0".repeat(64) }, ...raw.components.slice(1)],
      },
      { future: { expiresAt: FIXTURE_EXPIRES_AT } },
    ]) {
      expect(backupManifestWithoutExpirySha256({ ...raw, ...change })).not.toBe(digest);
    }
    const copy = sidecar(parseBackupSidecar(fixture()));
    expect(backupManifestBinding(copy, digest)).not.toBe(
      backupManifestBinding({ ...copy, manifestSha256: SHA }, digest),
    );
  });

  it("ignores unknown fields", () => {
    const raw = fixture();
    const parsed = parseBackupSidecar({
      ...raw,
      hint: "x",
      release: { ...(raw.release as object), channel: "stable" },
      payload: { ...(raw.payload as object), compression: "none" },
    });
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.sidecar).not.toHaveProperty("hint");
    expect(parsed.ok && parsed.sidecar.release).not.toHaveProperty("channel");
    expect(parsed.ok && parsed.sidecar.payload).not.toHaveProperty("compression");
  });

  it("accepts a scope, label key and recipient kind a later release writes", () => {
    const raw = fixture();
    const later = "age1tag1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
    const parsed = sidecar(
      parseBackupSidecar({
        ...raw,
        scope: "future-scope",
        labels: { ...(raw.labels as object), "vendor.note": "kept" },
        payload: { ...(raw.payload as object), recipients: [later] },
      }),
    );
    expect(parsed.scope).toBe("future-scope");
    expect(parsed.labels["vendor.note"]).toBe("kept");
    expect(parsed.payload.recipients).toEqual([later]);
  });

  it("reads the expiry of a sidecar it cannot parse", () => {
    expect(parseBackupSidecar({ ...fixture(), version: 2 })).toMatchObject({
      ok: false,
      expiresAt: FIXTURE_EXPIRES_AT,
    });
    expect(parseBackupSidecar({ ...fixture(), labels: { "Bad Key": "x" } })).toMatchObject({
      ok: false,
      instance: FIXTURE_INSTANCE,
      name: FIXTURE_NAME,
      createdAt: FIXTURE_CREATED_AT,
      expiresAt: FIXTURE_EXPIRES_AT,
    });
  });

  it("reads only well-formed loose fields", () => {
    expect(
      parseBackupSidecar({
        format: BACKUP_SIDECAR_FORMAT,
        version: 2,
        instance: "../elsewhere",
        name: 7,
        createdAt: "yesterday",
        expiresAt: FIXTURE_EXPIRES_AT,
      }),
    ).toEqual({
      ok: false,
      reason: expect.any(String),
      instance: null,
      name: null,
      createdAt: null,
      expiresAt: FIXTURE_EXPIRES_AT,
    });
  });

  it("refuses what is not a sidecar and reads nothing from it", () => {
    for (const raw of [null, "x", [], 7, { ...fixture(), format: "other" }])
      expect(parseBackupSidecar(raw)).toEqual({
        ok: false,
        reason: expect.any(String),
        instance: null,
        name: null,
        createdAt: null,
        expiresAt: null,
      });
  });

  it("refuses a payload that names another object", () => {
    const raw = fixture();
    const payload = raw.payload as Record<string, unknown>;
    for (const change of [
      { file: payloadObjectName(ID, FIXTURE_NAME, true) },
      { file: payloadObjectName(FIXTURE_INSTANCE, FIXTURE_NAME, false) },
      { file: "../other.omxbackup.age" },
    ])
      expect(parseBackupSidecar({ ...raw, payload: { ...payload, ...change } })).toMatchObject({
        ok: false,
        instance: FIXTURE_INSTANCE,
      });
  });

  it("refuses an encryption flag that disagrees with the recipients", () => {
    const raw = fixture();
    const payload = raw.payload as Record<string, unknown>;
    expect(parseBackupSidecar({ ...raw, payload: { ...payload, recipients: [] } }).ok).toBe(false);
    expect(
      parseBackupSidecar({
        ...raw,
        payload: {
          ...payload,
          encrypted: false,
          file: payloadObjectName(FIXTURE_INSTANCE, FIXTURE_NAME, false),
        },
      }).ok,
    ).toBe(false);
  });

  it("refuses a missing or malformed digest, size or time", () => {
    const raw = fixture();
    const payload = raw.payload as Record<string, unknown>;
    for (const change of [
      { manifestSha256: "0".repeat(63) },
      { manifestSha256: undefined },
      { manifestBindingSha256: undefined },
      { manifestBindingSha256: "invalid" },
      { createdAt: "2026-12-01" },
      { release: { release: "v1.0.0", manifestDigest: "x" } },
      { payload: { ...payload, sizeBytes: -1 } },
      { payload: { ...payload, sizeBytes: 1.5 } },
      { payload: { ...payload, sha256: "A".repeat(64) } },
    ])
      expect(parseBackupSidecar({ ...raw, ...change }).ok).toBe(false);
  });

  it("refuses a calendar date that does not exist", () => {
    for (const createdAt of ["2026-02-30T00:00:00Z", "2026-12-01T24:00:00Z"])
      expect(parseBackupSidecar({ ...fixture(), createdAt })).toMatchObject({
        ok: false,
        createdAt: null,
      });
  });

  it("reads the sidecar of its own object", () => {
    const objectName = sidecarObjectName(FIXTURE_INSTANCE, FIXTURE_NAME);
    expect(sidecar(parseBackupSidecarObject(objectName, fixture()))).toEqual(fixture());
  });

  it("refuses a sidecar listed under a neighbour's object and acts only for the object's owner", () => {
    const objectName = sidecarObjectName(ID, "x");
    expect(parseBackupSidecarObject(objectName, fixture())).toEqual({
      ok: false,
      reason: "Backup sidecar does not belong to its object",
      instance: ID,
      name: "x",
      createdAt: FIXTURE_CREATED_AT,
      expiresAt: FIXTURE_EXPIRES_AT,
    });
    expect(parseBackupSidecarObject(objectName, { ...fixture(), version: 2 })).toMatchObject({
      ok: false,
      instance: ID,
      name: "x",
    });
  });

  it("refuses a renamed sidecar object", () => {
    for (const objectName of [
      sidecarObjectName(FIXTURE_INSTANCE, "renamed"),
      `${FIXTURE_INSTANCE}.${FIXTURE_NAME}.json`,
      `${FIXTURE_NAME}.omxbackup.json`,
    ])
      expect(parseBackupSidecarObject(objectName, fixture())).toMatchObject({
        ok: false,
        reason: "Backup sidecar does not belong to its object",
      });
    expect(parseBackupSidecarObject(`${FIXTURE_NAME}.omxbackup.json`, fixture())).toMatchObject({
      instance: null,
      name: null,
    });
  });

  it("reads a release without a registry digest as null", () => {
    const raw = fixture();
    const release = { ...(raw.release as Record<string, unknown>) };
    delete release.ociDigest;
    expect(sidecar(parseBackupSidecar({ ...raw, release })).release).toEqual({
      release: "v1.0.0",
      manifestDigest: "524f04ab3c097f3991d320cdef669d9b003a8b9f693431e1e4cbfed61963741b",
      ociDigest: null,
    });
    expect(sidecar(parseBackupSidecar({ ...raw, release: null })).release).toBeNull();
  });

  it("names the objects with the instance id", () => {
    expect(sidecarObjectName(ID, "2026-12-01T04-23-00Z")).toBe(
      `${ID}.2026-12-01T04-23-00Z.omxbackup.json`,
    );
    expect(payloadObjectName(ID, "2026-12-01T04-23-00Z", true)).toBe(
      `${ID}.2026-12-01T04-23-00Z.omxbackup.age`,
    );
    expect(payloadObjectName(ID, "2026-12-01T04-23-00Z", false)).toBe(
      `${ID}.2026-12-01T04-23-00Z.omxbackup`,
    );
    expect(payloadObjectName(ID, "x".repeat(128), true)).toMatch(TARGET_OBJECT_NAME_PATTERN);
    expect(sidecarObjectName(ID, "x".repeat(128))).toHaveLength(180);
    expect(objectInstance(`${ID}.b1.omxbackup`)).toBe(ID);
    expect(objectInstance(`${ID}.b1.omxbackup.json`)).toBe(ID);
    expect(objectInstance("b1.omxbackup")).toBeNull();
    expect(objectInstance(ID)).toBeNull();
    expect(objectInstance(`${ID.toUpperCase()}.b1.omxbackup`)).toBeNull();
  });

  it("refuses names outside the object name pattern", () => {
    expect(() => payloadObjectName("not-a-uuid", "b1", true)).toThrow();
    expect(() => sidecarObjectName(ID, "../b1")).toThrow();
    expect(() => sidecarObjectName(ID, "x".repeat(129))).toThrow();
  });

  it("builds a sidecar the reader reads back", () => {
    const manifest = {
      name: "b1",
      createdAt: FIXTURE_CREATED_AT,
      expiresAt: FIXTURE_EXPIRES_AT,
      scope: "instance",
      labels: { "openmapx.purpose": "scheduled", "openmapx.targetRelease": "v1.1.0" },
      release: { release: "v1.0.0", manifestDigest: SHA, ociDigest: null },
    };
    const payload = {
      file: payloadObjectName(ID, "b1", false),
      sizeBytes: 10,
      sha256: SHA,
      encrypted: false,
      recipients: [],
    };
    const built = buildBackupSidecar({
      instance: ID,
      manifest,
      manifestSha256: SHA,
      manifestWithoutExpirySha256: SHA,
      payload,
    });
    expect(built).toEqual({
      format: BACKUP_SIDECAR_FORMAT,
      version: 1,
      instance: ID,
      ...manifest,
      manifestSha256: SHA,
      manifestWithoutExpirySha256: SHA,
      manifestBindingSha256: backupManifestBinding(built, SHA),
      payload,
    });
    expect(sidecar(parseBackupSidecar(JSON.parse(JSON.stringify(built))))).toEqual(built);
    expect(() =>
      buildBackupSidecar({
        instance: ID,
        manifest,
        manifestSha256: SHA,
        manifestWithoutExpirySha256: SHA,
        payload: { ...payload, file: payloadObjectName(ID, "b2", false) },
      }),
    ).toThrow();
  });
});
