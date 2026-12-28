import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { services as coreServices } from "@openmapx/core/server";
import { PROVIDER_POLICY_BASELINE } from "../../src/lib/provider-baseline";

/** The committed format 1 manifest every release must read. */
export const FORMAT_ONE_FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../core/src/services/__tests__/fixtures/backup-manifest-format-1.json",
);

/** Copy the committed format 1 manifest into `backups/<name>/manifest.json`. */
export function copyFormatOneFixture(backupsRoot: string, name: string): string {
  const directory = join(backupsRoot, name);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  copyFileSync(FORMAT_ONE_FIXTURE, join(directory, "manifest.json"));
  return directory;
}

type Fields = Record<string, unknown>;

/** Writes a complete scheduled backup of the instance, which this release restores in full. */
export function writeScheduledBackup(
  infraDir: string,
  name: string,
  changes: Fields = {},
): coreServices.BackupManifest {
  const directory = join(infraDir, "backups", name);
  mkdirSync(directory, { mode: 0o700 });
  const manifest = JSON.parse(readFileSync(FORMAT_ONE_FIXTURE, "utf8"));
  for (const member of manifest.components) {
    member.sizeBytes = 1;
    writeFileSync(join(directory, member.file), "x", { mode: 0o600 });
  }
  Object.assign(
    manifest,
    {
      name,
      instanceId: coreServices.readInstanceId(infraDir),
      keys: coreServices.readBackupKeyFingerprints(infraDir),
      labels: { "openmapx.purpose": "scheduled" },
      databaseMigration: { tag: "0001_database_objects", when: PROVIDER_POLICY_BASELINE },
    },
    changes,
  );
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest), { mode: 0o400 });
  return coreServices.parseBackupManifest(manifest, "fixture");
}

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function filledComponent(value: unknown): unknown {
  if (!isFields(value)) return value;
  return {
    sha256: "0".repeat(64),
    ...(value.kind === "volume" ? { resolvedName: "openmapx_test-volume" } : {}),
    ...(value.kind === "database" ? { postgresUser: "postgres", postgresDb: "openmapx" } : {}),
    ...value,
  };
}

/**
 * A format 1 manifest built from the fields a test cares about. It fills
 * service versions, component digests, database credentials, resolved volume
 * names, key fingerprints and the longest expiry; a field given as
 * `undefined` is left out of the written JSON.
 */
export function formatOneManifest(raw: Fields): Fields {
  let expiresAt: string | undefined;
  try {
    expiresAt =
      typeof raw.createdAt === "string"
        ? coreServices.backupRetentionExpiry(raw.createdAt, 36500)
        : undefined;
  } catch {
    expiresAt = undefined;
  }
  return {
    formatVersion: coreServices.BACKUP_FORMAT_VERSION,
    instanceId: "4c1f3a52-8d0e-4b7a-9e21-6f5d8c3b2a10",
    ...(expiresAt === undefined ? {} : { expiresAt }),
    scope: "instance",
    labels: {},
    release: null,
    databaseMigration:
      Array.isArray(raw.services) && raw.services.some((s) => s.id === "postgis")
        ? { tag: "0001_database_objects", when: PROVIDER_POLICY_BASELINE }
        : null,
    keys: { secretsKey: "a".repeat(64), erasureJournalKey: "b".repeat(64) },
    components: [],
    ...raw,
    ...(Array.isArray(raw.services)
      ? {
          services: raw.services.map((service) =>
            isFields(service) ? { version: "1.0.0", ...service } : service,
          ),
        }
      : {}),
    ...(Array.isArray(raw.components) ? { components: raw.components.map(filledComponent) } : {}),
  };
}
