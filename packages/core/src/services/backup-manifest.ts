import { COMPONENT_ID_PATTERN } from "../component-id";
import { BACKUP_FORMAT_VERSION } from "./backup-format";
import { BACKUP_SCOPES, backupLabelsSchema } from "./backup-labels";
import { backupRetentionExpiry } from "./backup-retention";
import { CORE_SERVICE_ID } from "./core-service-ids";
import { INSTANCE_ID_PATTERN } from "./instance-id";
import { isSafePostgresIdentifier } from "./manifest-schema";
import { PLATFORM_DATABASE_NAME } from "./provisioned-secrets";

/**
 * Manifest format 1 (`manifest.json` in each backup directory) and its one
 * parser. A later release may add fields, labels and component kinds in
 * place: the parser ignores fields and labels it does not know, keeps
 * components of an unknown kind aside so their integrity can still be
 * checked, and refuses a higher `formatVersion`. Every field reaches Docker
 * volume mounts, database command arguments or file paths, so each one is
 * shape-checked and bounded here rather than only where it is used.
 */

export const RECOVERY_KIT_FILE = "recovery-kit.tar";
export const EXTENSION_STATE_FILE = "extension-state.tar.gz";
/**
 * The most bytes `manifest.json` may hold. Every reader of a backup store and
 * every import of a portable file refuses a larger manifest, so a backup never
 * writes one.
 */
export const BACKUP_MANIFEST_MAX_BYTES = 1024 * 1024;

interface FileFields {
  file: string;
  sizeBytes: number;
  sha256: string;
}

export interface BackupDatabaseComponent extends FileFields {
  kind: "database";
  service: string;
  volume: string;
  postgresUser: string;
  postgresDb: string;
}

export interface BackupVolumeComponent extends FileFields {
  kind: "volume";
  service: string;
  volume: string;
  /** The Docker volume name at backup time, so a changed Compose project name still restores. */
  resolvedName: string;
}

export interface BackupRecoveryKitComponent extends FileFields {
  kind: "recovery-kit";
  journal: { coverageStartedAt: string; requests: number };
}

export interface BackupExtensionStateComponent extends FileFields {
  kind: "extension-state";
  extensions: Array<{ id: string; version: string }>;
}

export type BackupComponent =
  | BackupDatabaseComponent
  | BackupVolumeComponent
  | BackupRecoveryKitComponent
  | BackupExtensionStateComponent;

export interface ForeignBackupComponent extends FileFields {
  kind: string;
}

/** The release an installation had applied, as its configuration generation pinned it. */
export interface BackupRelease {
  release: string;
  /** Canonical-JSON digest of the release manifest: 64 lower-case hex, no prefix. */
  manifestDigest: string;
  /** Registry digest of the release, 64 lower-case hex without prefix; null when none was recorded. */
  ociDigest: string | null;
}

/**
 * A migration the API database recorded: its `when`, which the migrator stores
 * as `created_at`, and its journal tag, or null when neither the applied
 * release nor the migration journal names it.
 */
export interface BackupDatabaseMigration {
  tag: string | null;
  when: number;
}

export interface BackupManifest {
  instanceId?: string;
  formatVersion: typeof BACKUP_FORMAT_VERSION;
  name: string;
  createdAt: string;
  /** Latest allowed expiry, portable and never extended by a longer policy. */
  expiresAt: string;
  /** A `BackupScope` when this release knows it. */
  scope: string;
  labels: Readonly<Record<string, string>>;
  /** The applied release when the backup was taken; null for a locally built release. */
  release: BackupRelease | null;
  /** The newest migration the API database had applied; null when the backup holds no API database. */
  databaseMigration: BackupDatabaseMigration | null;
  /** SHA-256 fingerprints of the key files, never the keys. */
  keys: { secretsKey: string; erasureJournalKey: string };
  services: Array<{ id: string; version: string }>;
  components: BackupComponent[];
  /** Components of a kind this release does not know, kept so integrity can still be checked. */
  foreignComponents: ForeignBackupComponent[];
  /** `file` of every component, known and foreign, in manifest order. */
  componentOrder: string[];
}

export function backupOwnership(
  manifest: BackupManifest,
  instanceId: string | null,
  keys: BackupManifest["keys"] | null,
) {
  return {
    foreign: !instanceId || manifest.instanceId !== instanceId,
    incompatibleKeys:
      !keys ||
      keys.secretsKey !== manifest.keys.secretsKey ||
      keys.erasureJournalKey !== manifest.keys.erasureJournalKey,
  };
}

// Leading char must be alphanumeric: this rejects "." / ".." (which, joined into
// the backups directory, resolve to the backups root or its parent) and
// leading-dash names. ISO-timestamp default names start with a digit.
const NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const NAME_MAX_LENGTH = 128;
// Docker volume names, per Docker's grammar. This has no "/", so a manifest
// cannot turn `docker run -v <name>:/target` into an arbitrary host bind mount.
const VOLUME_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const VOLUME_NAME_MAX_LENGTH = 255;
// Backup archives are bare siblings of manifest.json, never paths or traversal.
const BACKUP_FILE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const BACKUP_FILE_MAX_LENGTH = 255;
const MANIFEST_FILE = "manifest.json";
const RELEASE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MIGRATION_TAG_REGEX = /^\d{4}_[a-z0-9_]{1,120}$/;
const DIGEST_REGEX = /^[a-f0-9]{64}$/;
const SCOPE_REGEX = /^[a-z][a-z0-9-]{0,31}$/;
const KIND_REGEX = /^[a-z][a-z0-9-]{0,63}$/;
// Service and extension versions: the 256 printable ASCII characters a semantic
// version in a community manifest or `extension.json` may reach.
const VERSION_REGEX = /^[\x20-\x7E]{1,256}$/;
// ISO 8601 in UTC, as `Date.prototype.toISOString` writes it; other forms
// would leave validity to the engine's `Date.parse` heuristics.
const TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const MAX_SERVICES = 256;
/** The most components, known and foreign, one manifest lists. */
export const BACKUP_MAX_COMPONENTS = 1024;
const MAX_COMPONENTS = BACKUP_MAX_COMPONENTS;
// One installed extension per community repository (at most 256) plus one per
// integration record (at most 256).
const MAX_EXTENSIONS = 512;
const DATABASE_SUFFIX = ".dump";
const VOLUME_SUFFIX = ".tar.gz";
const KNOWN_KINDS = new Set(["database", "volume", "recovery-kit", "extension-state"]);

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(object: Fields, key: string): unknown {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

function matches(value: unknown, pattern: RegExp, maxLength = Number.MAX_SAFE_INTEGER): boolean {
  return typeof value === "string" && value.length <= maxLength && pattern.test(value);
}

// A real calendar instant: `Date.parse` rolls `02-30` into March and accepts
// hour 24, so the parsed instant must write back as the same text, with the
// fraction normalised to milliseconds.
function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !TIMESTAMP_REGEX.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const [whole, fraction = ""] = value.slice(0, -1).split(".");
  return new Date(parsed).toISOString() === `${whole}.${fraction.padEnd(3, "0")}Z`;
}

/**
 * The manifest's grammars, shared with the sidecar written beside each
 * off-host copy, which must never be stricter than the manifest it copies.
 */
export {
  DIGEST_REGEX as BACKUP_DIGEST_PATTERN,
  isTimestamp as isBackupTimestamp,
  NAME_REGEX as BACKUP_NAME_PATTERN,
  RELEASE_ID_REGEX as BACKUP_RELEASE_ID_PATTERN,
  SCOPE_REGEX as BACKUP_SCOPE_PATTERN,
};

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseRelease(value: unknown, context: string): BackupRelease | null {
  if (value === null) return null;
  if (!isFields(value)) throw new Error(`Malformed backup release in ${context}`);
  const release = field(value, "release");
  const manifestDigest = field(value, "manifestDigest");
  const ociDigest = field(value, "ociDigest");
  if (
    !matches(release, RELEASE_ID_REGEX) ||
    !matches(manifestDigest, DIGEST_REGEX) ||
    !(ociDigest === null || matches(ociDigest, DIGEST_REGEX))
  ) {
    throw new Error(`Malformed backup release in ${context}`);
  }
  return {
    release: release as string,
    manifestDigest: manifestDigest as string,
    ociDigest: ociDigest as string | null,
  };
}

function parseDatabaseMigration(value: unknown, context: string): BackupDatabaseMigration | null {
  if (value === null) return null;
  if (!isFields(value)) throw new Error(`Malformed backup database migration in ${context}`);
  const tag = field(value, "tag");
  const when = field(value, "when");
  if (
    !(tag === null || matches(tag, MIGRATION_TAG_REGEX)) ||
    typeof when !== "number" ||
    !Number.isSafeInteger(when) ||
    when <= 0
  ) {
    throw new Error(`Malformed backup database migration in ${context}`);
  }
  return { tag: tag as string | null, when };
}

function parseKeys(value: unknown, context: string): BackupManifest["keys"] {
  if (!isFields(value)) throw new Error(`Malformed backup key fingerprints in ${context}`);
  const secretsKey = field(value, "secretsKey");
  const erasureJournalKey = field(value, "erasureJournalKey");
  if (!matches(secretsKey, DIGEST_REGEX) || !matches(erasureJournalKey, DIGEST_REGEX)) {
    throw new Error(`Malformed backup key fingerprints in ${context}`);
  }
  return { secretsKey: secretsKey as string, erasureJournalKey: erasureJournalKey as string };
}

function parseServices(value: unknown, context: string): BackupManifest["services"] {
  if (!Array.isArray(value) || value.length > MAX_SERVICES) {
    throw new Error(`Malformed backup services in ${context}`);
  }
  const seen = new Set<string>();
  return value.map((entry) => {
    if (!isFields(entry)) throw new Error(`Malformed service entry in ${context}`);
    const id = field(entry, "id");
    const version = field(entry, "version");
    if (!matches(id, COMPONENT_ID_PATTERN)) throw new Error(`Invalid service id in ${context}`);
    if (!matches(version, VERSION_REGEX)) {
      throw new Error(`Invalid service version in ${context}: ${id as string}`);
    }
    if (seen.has(id as string)) {
      throw new Error(`Duplicate service id in ${context}: ${id as string}`);
    }
    seen.add(id as string);
    return { id: id as string, version: version as string };
  });
}

function parseFileFields(entry: Fields, context: string): FileFields {
  const file = field(entry, "file");
  const sizeBytes = field(entry, "sizeBytes");
  const sha256 = field(entry, "sha256");
  if (!matches(file, BACKUP_FILE_REGEX, BACKUP_FILE_MAX_LENGTH) || file === MANIFEST_FILE) {
    throw new Error(`Invalid backup file in ${context}`);
  }
  if (!isCount(sizeBytes)) throw new Error(`Invalid backup size in ${context}: ${file as string}`);
  if (!matches(sha256, DIGEST_REGEX)) {
    throw new Error(`Invalid backup digest in ${context}: ${file as string}`);
  }
  return { file: file as string, sizeBytes, sha256: sha256 as string };
}

function serviceVolume(entry: Fields, files: FileFields, context: string) {
  const service = field(entry, "service");
  const volume = field(entry, "volume");
  if (!matches(service, COMPONENT_ID_PATTERN)) {
    throw new Error(`Invalid component service in ${context}: ${files.file}`);
  }
  if (!matches(volume, VOLUME_NAME_REGEX, VOLUME_NAME_MAX_LENGTH)) {
    throw new Error(`Invalid volume name in ${context}: ${files.file}`);
  }
  return { service: service as string, volume: volume as string };
}

function parseExtensions(
  value: unknown,
  context: string,
): BackupExtensionStateComponent["extensions"] {
  if (!Array.isArray(value) || value.length > MAX_EXTENSIONS) {
    throw new Error(`Malformed extension list in ${context}`);
  }
  const seen = new Set<string>();
  return value.map((entry) => {
    if (!isFields(entry)) throw new Error(`Malformed extension entry in ${context}`);
    const id = field(entry, "id");
    const version = field(entry, "version");
    if (!matches(id, COMPONENT_ID_PATTERN)) throw new Error(`Invalid extension id in ${context}`);
    if (!matches(version, VERSION_REGEX)) {
      throw new Error(`Invalid extension version in ${context}: ${id as string}`);
    }
    if (seen.has(id as string)) {
      throw new Error(`Duplicate extension id in ${context}: ${id as string}`);
    }
    seen.add(id as string);
    return { id: id as string, version: version as string };
  });
}

function parseKnownComponent(
  kind: string,
  entry: Fields,
  files: FileFields,
  context: string,
): BackupComponent {
  switch (kind) {
    case "database": {
      if (!files.file.endsWith(DATABASE_SUFFIX)) {
        throw new Error(`A database file must end in ${DATABASE_SUFFIX} in ${context}`);
      }
      const postgresUser = field(entry, "postgresUser");
      const postgresDb = field(entry, "postgresDb");
      if (typeof postgresUser !== "string" || !isSafePostgresIdentifier(postgresUser)) {
        throw new Error(`Invalid postgres user in ${context}: ${files.file}`);
      }
      if (typeof postgresDb !== "string" || !isSafePostgresIdentifier(postgresDb)) {
        throw new Error(`Invalid postgres database in ${context}: ${files.file}`);
      }
      return {
        kind,
        ...serviceVolume(entry, files, context),
        ...files,
        postgresUser,
        postgresDb,
      };
    }
    case "volume": {
      if (!files.file.endsWith(VOLUME_SUFFIX)) {
        throw new Error(`A volume file must end in ${VOLUME_SUFFIX} in ${context}`);
      }
      const resolvedName = field(entry, "resolvedName");
      if (!matches(resolvedName, VOLUME_NAME_REGEX, VOLUME_NAME_MAX_LENGTH)) {
        throw new Error(`Invalid docker volume name in ${context}: ${files.file}`);
      }
      return {
        kind,
        ...serviceVolume(entry, files, context),
        resolvedName: resolvedName as string,
        ...files,
      };
    }
    case "recovery-kit": {
      if (files.file !== RECOVERY_KIT_FILE) {
        throw new Error(`The recovery kit must be ${RECOVERY_KIT_FILE} in ${context}`);
      }
      const journal = field(entry, "journal");
      const coverageStartedAt = isFields(journal) ? field(journal, "coverageStartedAt") : undefined;
      const requests = isFields(journal) ? field(journal, "requests") : undefined;
      if (!isTimestamp(coverageStartedAt) || !isCount(requests)) {
        throw new Error(`Malformed recovery kit journal in ${context}`);
      }
      return { kind, ...files, journal: { coverageStartedAt, requests } };
    }
    default: {
      if (files.file !== EXTENSION_STATE_FILE) {
        throw new Error(`The extension state must be ${EXTENSION_STATE_FILE} in ${context}`);
      }
      return {
        kind: "extension-state",
        ...files,
        extensions: parseExtensions(field(entry, "extensions"), context),
      };
    }
  }
}

function parseComponents(
  value: unknown,
  serviceIds: ReadonlySet<string>,
  context: string,
): Pick<BackupManifest, "components" | "foreignComponents" | "componentOrder"> {
  if (!Array.isArray(value) || value.length > MAX_COMPONENTS) {
    throw new Error(`Malformed backup components in ${context}`);
  }
  const components: BackupComponent[] = [];
  const foreignComponents: ForeignBackupComponent[] = [];
  const componentOrder: string[] = [];
  const seenFiles = new Set<string>();
  for (const entry of value) {
    if (!isFields(entry)) throw new Error(`Malformed component entry in ${context}`);
    const kind = field(entry, "kind");
    if (!matches(kind, KIND_REGEX)) throw new Error(`Invalid component kind in ${context}`);
    const files = parseFileFields(entry, context);
    if (seenFiles.has(files.file)) throw new Error(`Duplicate backup file in ${context}`);
    seenFiles.add(files.file);
    componentOrder.push(files.file);
    if (!KNOWN_KINDS.has(kind as string)) {
      foreignComponents.push({ kind: kind as string, ...files });
      continue;
    }
    const component = parseKnownComponent(kind as string, entry, files, context);
    if (
      (component.kind === "database" || component.kind === "volume") &&
      !serviceIds.has(component.service)
    ) {
      throw new Error(
        `Component ${component.file} names a service the backup does not list in ${context}`,
      );
    }
    components.push(component);
  }
  return { components, foreignComponents, componentOrder };
}

/**
 * Parse an untrusted manifest. Throws on anything format 1 does not allow;
 * fields it does not know are dropped, never copied into the result.
 */
export function parseBackupManifest(raw: unknown, context: string): BackupManifest {
  if (!isFields(raw)) throw new Error(`Malformed backup manifest in ${context}`);
  const formatVersion = field(raw, "formatVersion");
  if (
    typeof formatVersion === "number" &&
    Number.isSafeInteger(formatVersion) &&
    formatVersion > BACKUP_FORMAT_VERSION
  ) {
    throw new Error(
      `This backup was written by a newer release (format ${formatVersion}); restore it with that release`,
    );
  }
  // Manifests written before format 1 list their files per service and have
  // no components; plain-SQL dumps are among them. Some name no version.
  if (
    Array.isArray(field(raw, "services")) &&
    !Object.hasOwn(raw, "components") &&
    (!Object.hasOwn(raw, "formatVersion") || formatVersion === BACKUP_FORMAT_VERSION)
  ) {
    throw new Error(
      `Unsupported backup format in ${context}: the backup was written before backup format 1; restore it with the release that wrote it`,
    );
  }
  if (formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new Error(`Malformed backup format version in ${context}`);
  }
  const instanceId = field(raw, "instanceId");
  if (
    instanceId !== undefined &&
    (typeof instanceId !== "string" || !INSTANCE_ID_PATTERN.test(instanceId))
  )
    throw new Error(`Malformed backup instance id in ${context}`);
  const name = field(raw, "name");
  if (!matches(name, NAME_REGEX, NAME_MAX_LENGTH)) {
    throw new Error(`Malformed backup identity in ${context}`);
  }
  const createdAt = field(raw, "createdAt");
  const expiresAt = field(raw, "expiresAt");
  if (!isTimestamp(createdAt) || !isTimestamp(expiresAt)) {
    throw new Error(`Malformed backup timestamps in ${context}`);
  }
  try {
    backupRetentionExpiry(createdAt, 36500, expiresAt);
  } catch (error) {
    throw new Error(`${(error as Error).message} in ${context}`);
  }
  const scope = field(raw, "scope");
  if (!matches(scope, SCOPE_REGEX)) throw new Error(`Malformed backup scope in ${context}`);
  const labels = backupLabelsSchema.safeParse(field(raw, "labels"));
  if (!labels.success) throw new Error(`Malformed backup labels in ${context}`);
  if (!Object.hasOwn(raw, "release")) throw new Error(`Malformed backup release in ${context}`);
  const release = parseRelease(raw.release, context);
  if (!Object.hasOwn(raw, "databaseMigration")) {
    throw new Error(`Malformed backup database migration in ${context}`);
  }
  const databaseMigration = parseDatabaseMigration(raw.databaseMigration, context);
  const keys = parseKeys(field(raw, "keys"), context);
  const services = parseServices(field(raw, "services"), context);
  const parsedComponents = parseComponents(
    field(raw, "components"),
    new Set(services.map((service) => service.id)),
    context,
  );
  for (const kind of ["recovery-kit", "extension-state"] as const) {
    if (parsedComponents.components.filter((c) => c.kind === kind).length > 1) {
      throw new Error(`More than one ${kind} component in ${context}`);
    }
  }
  return {
    formatVersion: BACKUP_FORMAT_VERSION,
    ...(instanceId === undefined ? {} : { instanceId }),
    name: name as string,
    createdAt,
    expiresAt,
    scope: scope as string,
    labels: { ...labels.data },
    release,
    databaseMigration,
    keys,
    services,
    ...parsedComponents,
  };
}

function isKnownScope(scope: string): boolean {
  return (BACKUP_SCOPES as readonly string[]).includes(scope);
}

/** Validate finished backups separately from planning and forward-compatible inspection. */
export function finishedInstanceProblem(manifest: BackupManifest): string | null {
  if (manifest.scope !== "instance") return null;
  const targets = new Set<string>();
  const volumes = new Set<string>();
  let platform = 0;
  for (const component of manifest.components) {
    if (component.kind === "database" || component.kind === "volume") {
      const volume = `${component.service}/${component.volume}`;
      if (volumes.has(volume)) return `Duplicate backup volume target ${volume}`;
      volumes.add(volume);
      if (component.kind === "database" && component.postgresDb === PLATFORM_DATABASE_NAME) {
        if (component.service !== CORE_SERVICE_ID.postgis)
          return "The platform database must belong to postgis";
        platform++;
      }
    }
    const target =
      component.kind === "database"
        ? `database/${component.service}/${component.postgresDb}`
        : component.kind === "volume"
          ? `volume/${component.resolvedName}`
          : component.kind;
    if (targets.has(target)) return `Duplicate backup target ${target}`;
    targets.add(target);
  }
  if (platform !== 1) return "An instance backup needs exactly one postgis platform database dump";
  if (!manifest.databaseMigration) return "An instance backup needs database migration metadata";
  for (const kind of ["recovery-kit", "extension-state"]) {
    if (!targets.has(kind)) return `An instance backup needs a ${kind} archive`;
  }
  return null;
}

/** Why a full restore cannot safely use this manifest. */
export function fullRestoreRefusal(manifest: BackupManifest): string | null {
  if (manifest.foreignComponents.length > 0) {
    const kinds = [...new Set(manifest.foreignComponents.map((c) => c.kind))];
    return `This backup contains components of a kind this release does not know: ${kinds.join(", ")}`;
  }
  if (!isKnownScope(manifest.scope)) return `This backup has an unknown scope: ${manifest.scope}`;
  return finishedInstanceProblem(manifest);
}

function writtenComponent(component: BackupComponent): Record<string, unknown> {
  const files = { file: component.file, sizeBytes: component.sizeBytes, sha256: component.sha256 };
  switch (component.kind) {
    case "database":
      return {
        kind: component.kind,
        service: component.service,
        volume: component.volume,
        ...files,
        postgresUser: component.postgresUser,
        postgresDb: component.postgresDb,
      };
    case "volume":
      return {
        kind: component.kind,
        service: component.service,
        volume: component.volume,
        resolvedName: component.resolvedName,
        ...files,
      };
    case "recovery-kit":
      return {
        kind: component.kind,
        ...files,
        journal: {
          coverageStartedAt: component.journal.coverageStartedAt,
          requests: component.journal.requests,
        },
      };
    case "extension-state":
      return {
        kind: component.kind,
        ...files,
        extensions: component.extensions.map((e) => ({ id: e.id, version: e.version })),
      };
  }
}

function writtenManifest(manifest: BackupManifest) {
  return {
    formatVersion: BACKUP_FORMAT_VERSION,
    instanceId: manifest.instanceId,
    name: manifest.name,
    createdAt: manifest.createdAt,
    expiresAt: manifest.expiresAt,
    scope: manifest.scope,
    labels: { ...manifest.labels },
    release: manifest.release && {
      release: manifest.release.release,
      manifestDigest: manifest.release.manifestDigest,
      ociDigest: manifest.release.ociDigest,
    },
    databaseMigration: manifest.databaseMigration && {
      tag: manifest.databaseMigration.tag,
      when: manifest.databaseMigration.when,
    },
    keys: {
      secretsKey: manifest.keys.secretsKey,
      erasureJournalKey: manifest.keys.erasureJournalKey,
    },
    services: manifest.services.map((s) => ({ id: s.id, version: s.version })),
    components: manifest.components.map(writtenComponent),
  };
}

function assertFits(text: string): void {
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > BACKUP_MANIFEST_MAX_BYTES) {
    throw new Error(
      `The backup manifest would take ${bytes} bytes; a backup manifest holds at most ${BACKUP_MANIFEST_MAX_BYTES} bytes`,
    );
  }
}

/**
 * Refuses a manifest whose serialized form would exceed
 * `BACKUP_MANIFEST_MAX_BYTES`, without validating its fields. A backup runs
 * this before anything stops, on its manifest with every planned component at
 * the widest size and digest format 1 records.
 */
export function assertBackupManifestFits(manifest: BackupManifest): void {
  assertFits(`${JSON.stringify(writtenManifest(manifest), null, 2)}\n`);
}

/** Two-space JSON of a manifest `createBackup` built, trailing newline. */
export function serializeBackupManifest(manifest: BackupManifest): string {
  if (!isKnownScope(manifest.scope)) {
    throw new Error(`Refusing to write a backup manifest with an unknown scope: ${manifest.scope}`);
  }
  if (manifest.foreignComponents.length > 0) {
    throw new Error("Refusing to write a component of a kind this release does not know");
  }
  const written = writtenManifest(manifest);
  parseBackupManifest(written, `backup manifest ${manifest.name}`);
  const text = `${JSON.stringify(written, null, 2)}\n`;
  assertFits(text);
  return text;
}

function describeValue(value: string): string {
  const shown = value.length > 64 ? `${value.slice(0, 64)}…` : value;
  return `${JSON.stringify(shown)} (${value.length} characters)`;
}

/**
 * Serializes a manifest, first refusing a service version or migration tag
 * format 1 cannot record with a message that names the service or migration
 * and the value. A backup runs this on its manifest before it stops or writes
 * anything, so such a value refuses the backup instead of failing it after
 * every service was stopped and archived.
 */
export function serializeRecordableBackupManifest(manifest: BackupManifest): string {
  for (const { id, version } of manifest.services) {
    if (!matches(version, VERSION_REGEX)) {
      throw new Error(
        `Service ${id} has the version ${describeValue(version)}, which this backup format cannot record; it records 1 to 256 printable ASCII characters`,
      );
    }
  }
  const tag = manifest.databaseMigration?.tag;
  if (typeof tag === "string" && !matches(tag, MIGRATION_TAG_REGEX)) {
    throw new Error(
      `The API database's newest migration has the tag ${describeValue(tag)}, which this backup format cannot record`,
    );
  }
  return serializeBackupManifest(manifest);
}
