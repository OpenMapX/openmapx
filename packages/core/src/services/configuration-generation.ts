import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { JSON_SCHEMA, load as loadYaml } from "js-yaml";
import z from "zod/v4";
import { isComponentId } from "../component-id";
import { canonicalJson, type OpsResultFor } from "../ops";
import { type ConfigurationApplyResult, type EngineHold, engineHoldSchema } from "../ops/contract";
import {
  type TrustedConfigurationPayload,
  trustedConfigurationPayloadSchema,
} from "../ops/trusted-config";
import { OSM_QUERY_ENGINES_ENV, parseOsmQueryEngineSeed } from "../utils/osm-query-state";
import { ensureTraefikDynamicDirectory } from "./agent-state";
import { hostBackupRetentionDays } from "./backup-retention";
import { withBackupRetentionPolicyChange } from "./backup-retention-store";
import { CAPABILITY_SECRET_PREFIX, PLATFORM_CAPABILITY_CONSUMERS } from "./capability-endpoints";
import {
  GENERATED_SECRETS_DIRNAME,
  type RenderContext,
  renderCompose,
  resolveProxyHost,
} from "./compose-renderer";
import { integrationConfigEnvName, serviceConfigEnvName } from "./config-env-names";
import {
  configSchemaKeys,
  flattenResolvedConfig,
  resolveServiceConfigFromEnv,
  schemaProperties,
  serviceCredentialVariables,
} from "./config-resolver";
import {
  acquireConfigurationOwnership,
  ConfigurationWriterBusyError,
} from "./configuration-ownership";
import {
  missingRequiredConfiguration,
  validateTrustedConfigurationValues,
} from "./configuration-schema";
import { readContainerLoggingMode } from "./container-logging";
import type { ContainerBindMounts } from "./container-mounts";
import { CORE_SERVICE_ID } from "./core-service-ids";
import {
  CONFIGURATION_DIRECTORY,
  CONFIGURATION_GENERATION_BASE_PREFIX,
  CONFIGURATION_GENERATIONS,
  CURRENT_CONFIGURATION,
  configurationGenerationBasePath,
  type DesiredSelection,
  GENERATED_COMPOSE_FILE,
  GENERATED_HARDLINK_PLAN_FILE,
  invalidateAppliedSelection,
  publishAppliedSelection,
  readConfigurationGenerationBase,
  readDeploymentSetting,
  readOwnedStateFile,
  readServiceSelectionView,
  removeServiceSelectionFile,
  SERVICE_SELECTION_FILE,
  STACK_PROJECT,
  writeServiceSelectionFile,
} from "./deployment";
import { EXTENSIONS_SUBNET_ENV } from "./extension-networks";
import { readExternalProxyNetwork } from "./external-proxy";
import { resolveOsmQuerySettings } from "./osm-query-engines";
import {
  type PlatformConfiguration,
  platformConfigurationSchema,
  resolvePlatformConfiguration,
} from "./platform-configuration";
import {
  provisionedDatabaseRoles,
  provisionedSecretKeys,
  readProvisionedDatabaseSecrets,
  type UnreadableRoleState,
} from "./provisioned-secrets";
import { OVERRIDE_INPUTS, serializeOverrideInputs } from "./recovery-kit-services";
import { readCachedReleaseOciDigest } from "./release-cache";
import {
  canonicalReleaseManifest,
  parseReleaseManifest,
  RELEASE_ID_PATTERN,
  type ReleaseManifest,
  releaseManifestDigest,
  releaseServiceImages,
} from "./release-manifest";
import { releaseRelation } from "./release-order";
import {
  type ReleaseServiceFiles,
  releaseServiceFiles,
  ServiceFileError,
} from "./release-service-files";
import { releaseUpdateGenerations } from "./release-updates";
import { assertNoRestoreInProgress } from "./restore-instance-state";
import {
  buildApiServiceEnv,
  expandServiceSelection,
  parseServiceIdList,
  SERVICE_SELECTION_ENV,
} from "./selection";
import { describeServiceFiles, type ServiceFileReportLine } from "./service-file-report";
import {
  appliedServiceFilePath,
  collectServiceFileTrees,
  pathInServiceFileTree,
  type ResolvedServiceFiles,
  readGenerationServiceFiles,
  resolveServiceFiles,
  SERVICE_FILES_GENERATION_FILE,
  serializeGenerationServiceFiles,
  serviceFileTreePath,
  writeServiceFileTrees,
} from "./service-file-store";
import {
  overrideOverlay,
  readServiceOverrides,
  readTraefikDynamicOverrideNames,
  staleOverrides,
  traefikDynamicOverrideNames,
} from "./service-overrides";
import {
  TRAEFIK_DYNAMIC_FILE_NAME,
  TRAEFIK_DYNAMIC_GENERATION_DIRECTORY,
  TRAEFIK_ROUTES_FILE,
  TRAEFIK_STATIC_GENERATION_FILE,
  writeTraefikDynamicDirectory,
} from "./traefik-files";
import { renderTraefikDynamicConfiguration, renderTraefikDynamicYaml } from "./traefik-renderer";
import type { LoadedService } from "./types";
import { seedMissingWritableCopies, seedWritableCopies } from "./writable-copies";

const MAX_GENERATIONS = 16;
const MAX_GENERATION_BYTES = 2 * 1024 * 1024;
const RESOLVED_CONFIG_FILE = "resolved-config.generated.json";
/** The format version of a generation's resolved configuration. */
const RESOLVED_CONFIG_VERSION = 1;
/** The release whose images the generation pins, as its canonical manifest. */
const RELEASE_MANIFEST_FILE = "release-manifest.json";
/** The registry OCI digest (`sha256:…`) of the release the generation pins, when it was known at commit. */
const RELEASE_OCI_DIGEST_FILE = "release-oci-digest";
const OCI_DIGEST = /^sha256:[a-f0-9]{64}$/;
const GENERATION_IMAGES_FILE = "images.json";
/** The pinned `ops-agent` image whose bundled CLI belongs to the generation, or `local`. */
export const GENERATION_CLI_IMAGE_FILE = "cli-image";
/** Deployment environment fingerprint and effective backup age at commit time. */
export const GENERATION_ENV_RECORD_FILE = "env.json";
/** The services the PostgreSQL major guard held at an earlier image when the generation was committed. */
export const GENERATION_ENGINE_HOLDS_FILE = "engine-holds.json";
const REVISION = /^cfg1_[A-Za-z0-9_-]{43}$/;
const CLI_IMAGE_REFERENCE = /^(?:local|[a-z0-9._:/-]+@sha256:[a-f0-9]{64})$/;

export interface GenerationEnvironmentRecord {
  version: 1;
  sha256: string | null;
  names: string[];
  /** Previous ceiling for the next local backup policy change. */
  backupRetentionDays: number;
}

export interface EnvironmentDifference {
  changed: boolean;
  added: string[];
  removed: string[];
}

const generationEnvironmentRecordSchema = z.object({
  version: z.literal(1),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  names: z.array(z.string().min(1)),
  backupRetentionDays: z.number().int().min(1).max(36500),
});

function measureDeploymentEnvironment(infraDir: string, services: readonly LoadedService[] = []) {
  const bytes = readOwnedStateFile(join(infraDir, ".env"), 1024 * 1024, (contents) => {
    const env = parseEnv(contents.toString("utf8"));
    return serviceCredentialVariables(services).some((name) => Boolean(env[name]));
  });
  if (bytes === null) {
    return { sha256: null, names: [], hostRetention: undefined, parsed: {} };
  }
  const parsed = parseEnv(bytes.toString("utf8"));
  const names = Object.keys(parsed).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { sha256, names, hostRetention: parsed.RETENTION_BACKUP_DAYS, parsed };
}

/**
 * One configuration generation: everything a render needs that is not in the
 * manifests. `selectedRoots` is the selection being applied; config and
 * secrets may name any registered service, so a generation carries what was
 * saved for services that are not enabled yet.
 */
export type ConfigurationInput = Omit<TrustedConfigurationPayload, "selectedRoots"> & {
  selectedRoots: string[];
};

export interface CommitConfigurationOptions {
  infraDir: string;
  services: readonly LoadedService[];
  /** Integration schemas declare the environment overrides passed through to the API. */
  integrationSchemas?: ReadonlyMap<string, Record<string, unknown>>;
  input: ConfigurationInput;
  /** Tolerate selected services that are not installed (the default selection in a reduced checkout). */
  allowMissingSelected?: boolean;
  /** Verified Docker generations that still contain owned containers; absent means retain conservatively. */
  ownedServiceGenerations?: readonly { containerId: string; revisionIds: readonly string[] }[];
  /** A complete bounded acquisition; omission cannot prove a previous container disappeared. */
  observedServiceContainerIds?: readonly string[];
  /** The authenticated candidate identity; omitted, use a fresh activation identity (no ABA). */
  revisionId?: string;
  /** Applied identity to compare under writer ownership; null means no pointer. */
  expectedCurrentRevisionId?: string | null;
  /** Fixed executor correlation for a retained noncommit observation. */
  operationKey?: string;
  installationId?: string;
  signal?: AbortSignal;
  beforeCommit?: () => Promise<void>;
  /**
   * The local image id each enabled service's reference names, by service id,
   * recorded in the generation. It may leave out images that are not present
   * and may refuse the commit by throwing. Omitted, nothing is recorded.
   */
  imageIds?: (references: Readonly<Record<string, string>>) => Promise<Record<string, string>>;
  afterGenerationRename?: () => Promise<void>;
  afterCommit?: () => Promise<void>;
  /**
   * The service files to render: the selected release's, which the host CLI
   * reads from its image. Omitted, this process's own (its bundle's when
   * bundled, otherwise the checkout's).
   */
  releaseServiceFiles?: ReleaseServiceFiles;
  /**
   * The release whose images the generation pins. Omitted, the applied
   * generation's release is kept; null renders the manifests' own image tags.
   */
  release?: ReleaseManifest | null;
  /**
   * The bind mounts of every container, running or stopped: a service-file
   * tree one of them mounts is kept. Omitted (Docker can't tell), no tree is
   * removed.
   */
  containerBindMounts?: readonly ContainerBindMounts[];
  /**
   * Deployment settings for a process such as the release helper. Omitted
   * settings come from this process's environment, except the OSM query
   * settings and extensions subnet which read `infra/docker/.env`. Backup
   * retention always uses the deployment file when present, as Compose does.
   */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * The registry OCI digest (`sha256:…`) of the release the generation pins,
   * recorded in the generation. Omitted, the release cache's digest for that
   * release is recorded, if it has one.
   */
  releaseOciDigest?: string | null;
  /**
   * The services held at an earlier image, which `services` already render
   * at it, recorded in the generation. Omitted, no record is written, which
   * reads as no hold.
   */
  engineHolds?: readonly EngineHold[];
  /**
   * The restore-instance run this commit belongs to. While a run's progress
   * file is open, only a commit naming that run passes.
   */
  restoreInstanceRunId?: string;
}

export interface CommittedConfiguration {
  revisionId: string;
  enabledServiceIds: string[];
  /** Render advisories, such as optional bind mounts skipped for a missing source. */
  warnings: string[];
  /** Files beside the generation that were not written, and why; for every render's output. */
  stackFileProblems: string[];
  /**
   * The service files: their source under `OPENMAPX_RELEASE=local` and the
   * overrides in use, flagged and ignored. Each line has its level: render
   * and the agent log it as such.
   */
  serviceFileReport: ServiceFileReportLine[];
}

/** Evidence about THIS attempt, never inferred from a transport exception. */
export class ConfigurationGenerationError extends Error {
  constructor(
    readonly result: ConfigurationApplyResult,
    cause?: unknown,
  ) {
    super(cause instanceof Error ? cause.message : "Configuration generation failed", { cause });
    this.name = "ConfigurationGenerationError";
  }
}

/** `current` no longer names the generation a caller expected; nothing was changed. */
export class ConfigurationGenerationConflictError extends Error {
  constructor(readonly currentRevisionId: string | null) {
    super("Another configuration generation is current");
    this.name = "ConfigurationGenerationConflictError";
  }
}

/** An enabled service's required setting that has no value, by service. */
export interface MissingServiceSettings {
  serviceId: string;
  keys: string[];
}

/**
 * Enabled services lack a value for a setting their `configSchema` requires.
 * The operator fixes it, so the agent records it for the admin panel.
 */
export class RequiredServiceSettingsError extends Error {
  constructor(readonly missing: MissingServiceSettings[]) {
    super(
      `Required service settings have no value: ${missing
        .map(({ serviceId, keys }) => `${serviceId} (${keys.join(", ")})`)
        .join(
          "; ",
        )}. Set their SERVICE_<ID>_<KEY> variables in infra/docker/.env, then apply again.`,
    );
    this.name = "RequiredServiceSettingsError";
  }
}

export interface ConfigurationGenerationWriter {
  commit(options: Omit<CommitConfigurationOptions, "infraDir">): Promise<CommittedConfiguration>;
}
const liveWriters = new WeakSet<ConfigurationGenerationWriter>();
const writerCommits = new WeakMap<ConfigurationGenerationWriter, CommittedConfiguration>();
declare const nonCommitBrand: unique symbol;
export type OriginalConfigurationGenerationNonCommit = Readonly<{ [nonCommitBrand]: true }>;
type NonCommitSource = Readonly<{
  infraDir: string;
  installationId: string;
  operationKey: string;
  revisionId: string;
  expectedCurrentRevisionId: string;
  result: Extract<ConfigurationApplyResult, { outcome: "not_committed" }>;
}>;
const pendingNonCommits = new WeakMap<Error, NonCommitSource>(),
  nonCommitErrors = new WeakMap<Error, OriginalConfigurationGenerationNonCommit>(),
  nonCommitSources = new WeakMap<OriginalConfigurationGenerationNonCommit, NonCommitSource>();
export function configurationGenerationNonCommitForError(
  error: unknown,
): OriginalConfigurationGenerationNonCommit | undefined {
  return error instanceof Error ? nonCommitErrors.get(error) : undefined;
}
export function originalConfigurationGenerationNonCommitSource(
  value: OriginalConfigurationGenerationNonCommit,
): NonCommitSource {
  const source = nonCommitSources.get(value);
  if (!source) throw Error("Actual completed configuration writer noncommit required");
  return source;
}
export function assertConfigurationGenerationWriter(writer: ConfigurationGenerationWriter): void {
  if (!liveWriters.has(writer)) throw Error("Configuration writer is not available");
}
/** Exact evidence from this live writer, never a competing current-pointer read. */
export function configurationGenerationWriterCommit(
  writer: ConfigurationGenerationWriter,
): Readonly<CommittedConfiguration> | undefined {
  assertConfigurationGenerationWriter(writer);
  return writerCommits.get(writer);
}

/** Hold ownership before reading state used to construct a write, through all follow-up work. */
export async function withConfigurationGenerationWriter<T>(
  infraDir: string,
  run: (writer: ConfigurationGenerationWriter) => Promise<T>,
  signal?: AbortSignal,
  selectionEnv?: CommitConfigurationOptions["env"],
): Promise<T> {
  let release: (() => void) | undefined;
  let committed: CommittedConfiguration | undefined;
  let failure: unknown;
  let value!: T;
  let active = true;
  let pending: Promise<CommittedConfiguration> | undefined;
  let writer: ConfigurationGenerationWriter | undefined;
  try {
    release = await acquireConfigurationOwnership(infraDir, signal);
    const ownWriter: ConfigurationGenerationWriter = {
      commit: (options) => {
        if (!active || pending) throw new Error("Configuration writer is not available");
        selectionEnv = options.env ?? selectionEnv;
        pending = commitOwnedConfigurationGeneration({
          ...options,
          infraDir,
          signal: options.signal ?? signal,
        })
          .then((result) => {
            committed = result;
            writerCommits.set(ownWriter, result);
            return result;
          })
          .catch((error) => {
            if (
              error instanceof ConfigurationGenerationError &&
              error.result.outcome === "committed"
            )
              writerCommits.set(ownWriter, {
                revisionId: error.result.revisionId,
                enabledServiceIds: error.result.enabledServiceIds,
                warnings: [],
                stackFileProblems: [],
                serviceFileReport: [],
              });
            // Only this awaited native writer attempt, without an injected hook,
            // can record conclusive nonpublication while ownership is still held.
            if (
              error instanceof ConfigurationGenerationError &&
              error.result.outcome === "not_committed" &&
              !error.result.cleanupFailed &&
              options.revisionId &&
              options.expectedCurrentRevisionId &&
              options.operationKey &&
              options.installationId &&
              /^opk1_[A-Za-z0-9_-]{16,64}$/.test(options.operationKey) &&
              !options.beforeCommit &&
              !options.afterGenerationRename &&
              !options.afterCommit
            ) {
              try {
                if (currentConfigurationGeneration(infraDir) === options.expectedCurrentRevisionId)
                  pendingNonCommits.set(
                    error,
                    Object.freeze({
                      infraDir,
                      installationId: options.installationId,
                      operationKey: options.operationKey,
                      revisionId: options.revisionId,
                      expectedCurrentRevisionId: options.expectedCurrentRevisionId,
                      result: Object.freeze({ ...error.result }),
                    }),
                  );
              } catch {
                /* An unreadable pointer cannot prove nonpublication. */
              }
            }
            throw error;
          });
        return pending;
      },
    };
    writer = ownWriter;
    liveWriters.add(writer);
    value = await run(writer);
  } catch (error) {
    failure =
      error instanceof Error
        ? error
        : new Error("Configuration generation failed", { cause: error });
  }
  active = false;
  if (writer) liveWriters.delete(writer);
  // Even a misbehaving callback that did not await commit cannot release its fence early.
  try {
    await pending;
  } catch (error) {
    if (error instanceof ConfigurationGenerationError && error.result.outcome === "committed") {
      failure = new ConfigurationGenerationError(error.result, failure ?? error);
    } else {
      failure ??=
        error instanceof Error
          ? error
          : new Error("Configuration generation failed", { cause: error });
    }
  }
  if (failure && release) {
    // A failed switch can leave either side of the rename current. Repair
    // before unlocking so rollback can read the selection it must undo.
    try {
      repairSelectionView(infraDir, selectionEnv);
    } catch {
      // Preserve the original commit evidence. Startup retries the repair.
    }
  }
  const followUpFailed = failure !== undefined;
  let cleanupFailed = false;
  try {
    release?.();
  } catch (error) {
    cleanupFailed = true;
    failure ??=
      error instanceof Error
        ? error
        : new Error("Configuration generation failed", { cause: error });
  }
  if (failure) {
    const result: ConfigurationApplyResult =
      failure instanceof ConfigurationGenerationError
        ? failure.result
        : committed
          ? {
              outcome: "committed",
              revisionId: committed.revisionId,
              enabledServiceIds: committed.enabledServiceIds,
              followUp: followUpFailed ? "failed" : "complete",
              cleanupFailed: false,
            }
          : {
              outcome: "not_committed",
              reason: failure instanceof ConfigurationWriterBusyError ? "busy" : "failed",
              cleanupFailed: false,
            };
    const wrapped = new ConfigurationGenerationError(
      { ...result, cleanupFailed: result.cleanupFailed || cleanupFailed },
      failure,
    );
    const original = failure instanceof Error ? pendingNonCommits.get(failure) : undefined;
    if (
      original &&
      !cleanupFailed &&
      wrapped.result.outcome === "not_committed" &&
      !wrapped.result.cleanupFailed
    ) {
      const proof = Object.freeze({}) as OriginalConfigurationGenerationNonCommit;
      nonCommitSources.set(proof, original);
      nonCommitErrors.set(wrapped, proof);
    }
    throw wrapped;
  }
  return value;
}

function validateConfig(
  owner: string,
  values: Record<string, unknown>,
  schema: Record<string, unknown> | undefined,
): void {
  if (!validateTrustedConfigurationValues(values, schema)) {
    throw new Error(`Configuration of ${owner} does not match its schema`);
  }
}

function resolveInput(
  services: readonly LoadedService[],
  integrationSchemas: ReadonlyMap<string, Record<string, unknown>> | undefined,
  input: ConfigurationInput,
  allowMissingSelected: boolean,
  externalProxyNetwork: string | null | undefined,
  hostEnv: Record<string, string | undefined>,
) {
  const serviceById = new Map(services.map((service) => [service.manifest.id, service]));
  const expanded = expandServiceSelection([...services], input.selectedRoots, {
    allowMissingSelected,
    ...(externalProxyNetwork === undefined ? {} : { externalProxyNetwork }),
  });
  if (expanded.missingIds.length > 0) {
    throw new Error(`Selected service(s) are not installed: ${expanded.missingIds.join(", ")}`);
  }
  const enabledIds = new Set(expanded.enabledIds);
  const allServices = services.map((service) => ({
    ...service,
    enabled: enabledIds.has(service.manifest.id),
  }));
  const enabled = allServices.filter((service) => service.enabled);
  const known = (serviceId: string) => {
    const service = serviceById.get(serviceId);
    if (!service) throw new Error(`Configuration names an unknown service: ${serviceId}`);
    return service;
  };
  const serviceConfigs = new Map<string, Record<string, unknown>>();
  const serviceConfigEnvKeys = new Map<string, string[]>();
  const saved = new Map<string, ConfigurationInput["serviceConfigs"][number]>();
  for (const entry of input.serviceConfigs) {
    const service = known(entry.serviceId);
    validateConfig(entry.serviceId, entry.values, service.manifest.configSchema);
    saved.set(entry.serviceId, entry);
    if (entry.envKeys?.length) {
      // An env reference names a non-secret field of this service, and only one
      // the input carries no value for: the env layer wins over everything else.
      const fields = new Set(configSchemaKeys(service.manifest.configSchema).map(({ key }) => key));
      for (const key of entry.envKeys) {
        if (!fields.has(key) || key in entry.values) {
          throw new Error(`Configuration of ${entry.serviceId} has a bad env reference: ${key}`);
        }
      }
      serviceConfigEnvKeys.set(entry.serviceId, entry.envKeys);
    }
  }
  // default < saved < env: the input carries what was saved; the schema
  // defaults are the manifest's, so they follow the manifest being rendered.
  for (const service of allServices) {
    const entry = saved.get(service.manifest.id);
    const envKeys = new Set(entry?.envKeys ?? []);
    const defaults = Object.entries(
      flattenResolvedConfig(
        resolveServiceConfigFromEnv(service.manifest, {}, { firstParty: service.isBuiltIn }),
      ),
    ).filter(([key]) => !envKeys.has(key));
    const values = { ...Object.fromEntries(defaults), ...entry?.values };
    if (Object.keys(values).length > 0) serviceConfigs.set(service.manifest.id, values);
  }
  if (enabled.some((service) => service.manifest.id === CORE_SERVICE_ID.api)) {
    const passthroughKeys: string[] = [];
    for (const service of allServices) {
      for (const { key } of configSchemaKeys(service.manifest.configSchema)) {
        passthroughKeys.push(serviceConfigEnvName(service.manifest.id, key));
      }
    }
    for (const [integrationId, schema] of integrationSchemas ?? []) {
      for (const { key } of configSchemaKeys(schema)) {
        passthroughKeys.push(integrationConfigEnvName(integrationId, key));
      }
    }
    serviceConfigs.set(
      CORE_SERVICE_ID.api,
      buildApiServiceEnv(enabled, serviceConfigs.get(CORE_SERVICE_ID.api) ?? {}, passthroughKeys),
    );
  }
  const serviceSecrets = new Map<string, Record<string, string>>();
  for (const entry of input.serviceSecrets) {
    const service = known(entry.serviceId);
    const properties = schemaProperties(service.manifest.configSchema);
    // A provisioned connection string is no schema field. The CLI reads it
    // back from the previous generation; the commit writes it afresh.
    const provisioned = new Set(provisionedSecretKeys(service));
    const values = Object.fromEntries(
      Object.entries(entry.values).filter(([key]) => !provisioned.has(key)),
    );
    // A platform consumer holds each provider's token under a derived key,
    // which no schema of its own can declare.
    const consumer =
      service.isBuiltIn && Object.hasOwn(PLATFORM_CAPABILITY_CONSUMERS, entry.serviceId);
    for (const key of Object.keys(values)) {
      if (consumer && key.startsWith(CAPABILITY_SECRET_PREFIX)) continue;
      if (properties[key]?.["x-openmapx-secret"] !== true) {
        throw new Error(`Secret ${key} of ${entry.serviceId} is not a secret field`);
      }
    }
    serviceSecrets.set(entry.serviceId, values);
  }
  // Only a declared secret can receive a host value. Keep it out of the
  // service environment, Compose YAML and the API's passthrough variables.
  for (const service of allServices) {
    const { id, configSchema } = service.manifest;
    for (const [key, field] of Object.entries(schemaProperties(configSchema))) {
      if (field?.["x-openmapx-secret"] !== true) continue;
      const name = serviceConfigEnvName(id, key);
      const value = hostEnv[name];
      if (value === undefined) continue;
      const values = serviceSecrets.get(id) ?? {};
      if (Object.hasOwn(values, key))
        throw new Error(`Remove the conflicting host variable ${name} before rendering`);
      if (!value) continue;
      // The boundary between id and key is ambiguous (a-b/C and a/B_C).
      // Never pass a secret to a second service or a public config field.
      if (
        allServices.some(
          ({ manifest }) =>
            manifest.id !== id &&
            Object.keys(schemaProperties(manifest.configSchema)).some(
              (otherKey) => serviceConfigEnvName(manifest.id, otherKey) === name,
            ),
        )
      )
        throw new Error(`Ambiguous service credential variable ${name}`);
      values[key] = value;
      serviceSecrets.set(id, values);
    }
  }
  if (enabled.some((s) => s.isBuiltIn && s.manifest.id === "dawarich-app")) {
    const app = serviceSecrets.get("dawarich-app");
    const worker = serviceSecrets.get("dawarich-sidekiq");
    if (
      ["DATABASE_PASSWORD", "SECRET_KEY_BASE", "OIDC_CLIENT_SECRET"].some(
        (key) => !app?.[key] || app[key] !== worker?.[key],
      ) ||
      app?.DATABASE_PASSWORD !== serviceSecrets.get("dawarich-postgis")?.POSTGRES_PASSWORD
    )
      throw new Error(
        "Set matching Dawarich database, Rails and OIDC credentials in infra/docker/.env",
      );
  }
  // A service that declares a setting required runs only once the operator
  // supplied it. Services that are not enabled are not held to it.
  const missingRequired = enabled.flatMap((service) => {
    const serviceId = service.manifest.id;
    const missing = missingRequiredConfiguration(service.manifest.configSchema, {
      values: serviceConfigs.get(serviceId) ?? {},
      secretKeys: Object.keys(serviceSecrets.get(serviceId) ?? {}),
      envKeys: serviceConfigEnvKeys.get(serviceId) ?? [],
    });
    return missing.length > 0 ? [{ serviceId, keys: missing }] : [];
  });
  if (missingRequired.length > 0) throw new RequiredServiceSettingsError(missingRequired);
  return {
    appliedRoots: input.selectedRoots.filter((id) => serviceById.has(id)),
    allServices,
    enabled,
    enabledIdsOrdered: expanded.enabledIdsOrdered,
    serviceConfigs,
    serviceConfigEnvKeys,
    serviceSecrets,
  };
}

async function writeDurable(
  path: string,
  contents: string | Uint8Array,
  mode: number,
): Promise<void> {
  const handle = await open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    mode,
  );
  try {
    await handle.writeFile(contents);
    await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const UNSAFE = "Configuration generation is not owned by this user or has unsafe permissions";

function sameFileObservation(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.uid === right.uid &&
    left.gid === right.gid &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

/** The local POSIX directory boundary is trusted; pin and validate the final file. */
function readGenerationFile(
  path: string,
  before: BigIntStats,
  maximum: number,
  modes: readonly bigint[],
): { contents: Buffer; mode: bigint } {
  if (
    !before.isFile() ||
    before.nlink !== 1n ||
    before.uid !== BigInt(process.geteuid?.() ?? 0) ||
    !modes.includes(before.mode & 0o777n) ||
    before.size < 0n ||
    before.size > BigInt(maximum)
  ) {
    throw new Error(UNSAFE);
  }
  // NONBLOCK prevents a raced-in FIFO from blocking before fstat can reject it.
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!sameFileObservation(before, opened)) throw new Error(UNSAFE);
    const contents = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < contents.length) {
      const count = readSync(descriptor, contents, offset, contents.length - offset, offset);
      if (count === 0) throw new Error(UNSAFE);
      offset += count;
    }
    // Never follow growth with an unbounded allocation or read-to-EOF loop.
    if (readSync(descriptor, Buffer.alloc(1), 0, 1, offset) !== 0) throw new Error(UNSAFE);
    const after = fstatSync(descriptor, { bigint: true });
    if (!sameFileObservation(opened, after)) throw new Error(UNSAFE);
    return { contents, mode: opened.mode & 0o777n };
  } finally {
    closeSync(descriptor);
  }
}

function safeGenerationTree(path: string): { entries: number; bytes: number } {
  const owner = process.geteuid?.() ?? 0;
  const rootStats = lstatSync(path);
  if (
    !rootStats.isDirectory() ||
    rootStats.isSymbolicLink() ||
    rootStats.uid !== owner ||
    (rootStats.mode & 0o777) !== 0o700
  ) {
    throw new Error(UNSAFE);
  }
  let entries = 1;
  let bytes = 0;
  // Secret files are 0444 inside their 0700 directories (see
  // commitConfigurationGeneration); every other generated file is private.
  const visit = (directory: string, secrets: boolean) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      entries += 1;
      if (entries > 1024) throw new Error(UNSAFE);
      const child = join(directory, entry.name);
      const stats = lstatSync(child);
      if (stats.uid !== owner || stats.isSymbolicLink()) throw new Error(UNSAFE);
      if (stats.isDirectory()) {
        if ((stats.mode & 0o777) !== 0o700) throw new Error(UNSAFE);
        visit(child, secrets || (directory === path && entry.name === GENERATED_SECRETS_DIRNAME));
      } else if (stats.isFile()) {
        const modes = secrets ? [0o444] : [0o400, 0o600];
        if (stats.nlink !== 1 || !modes.includes(stats.mode & 0o777)) throw new Error(UNSAFE);
        bytes += stats.size;
      } else throw new Error(UNSAFE);
      if (bytes > MAX_GENERATION_BYTES) throw new Error(UNSAFE);
    }
  };
  visit(path, false);
  return { entries, bytes };
}

function generationDigest(path: string): string {
  safeGenerationTree(path);
  const digest = createHash("sha256").update("openmapx-trusted-generation-v1\0");
  let entries = 1;
  let bytes = 0;
  const visit = (directory: string, prefix = "", secrets = false) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const child = join(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (++entries > 1024) throw new Error(UNSAFE);
      const stats = lstatSync(child, { bigint: true });
      digest
        .update(entry.isDirectory() ? "d\0" : "f\0")
        .update(relative)
        .update("\0");
      if (entry.isDirectory()) {
        if (
          !stats.isDirectory() ||
          stats.uid !== BigInt(process.geteuid?.() ?? 0) ||
          (stats.mode & 0o777n) !== 0o700n
        ) {
          throw new Error(UNSAFE);
        }
        digest.update(String(stats.mode & 0o777n)).update("\0");
        visit(
          child,
          relative,
          secrets || (directory === path && entry.name === GENERATED_SECRETS_DIRNAME),
        );
      } else {
        const { contents, mode } = readGenerationFile(
          child,
          stats,
          MAX_GENERATION_BYTES - bytes,
          secrets ? [0o444n] : [0o400n, 0o600n],
        );
        bytes += contents.length;
        digest.update(String(mode)).update("\0").update(contents).update("\0");
      }
    }
  };
  visit(path);
  return digest.digest("base64url");
}

/** The current pointer's link text: the generation, relative to the pointer's directory. */
function pointerTarget(revisionId: string): string {
  return join(relativeTo(dirname(CURRENT_CONFIGURATION), CONFIGURATION_GENERATIONS), revisionId);
}

function relativeTo(from: string, to: string): string {
  const fromParts = from === "." ? [] : from.split("/");
  const toParts = to.split("/");
  let common = 0;
  while (common < fromParts.length && fromParts[common] === toParts[common]) common += 1;
  return [...fromParts.slice(common).map(() => ".."), ...toParts.slice(common)].join("/");
}

/** The applied generation's name, or null before the first render. */
export function currentConfigurationGeneration(infraDir: string): string | null {
  const current = join(infraDir, CURRENT_CONFIGURATION);
  let target: string;
  try {
    const stats = lstatSync(current);
    // The pointer is this user's: one swapped in by anyone else is refused.
    if (!stats.isSymbolicLink() || stats.uid !== (process.geteuid?.() ?? 0)) {
      throw new Error(UNSAFE);
    }
    target = readlinkSync(current);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const expected = pointerTarget("cfg1_");
  if (
    !target.startsWith(expected) ||
    !/^cfg1_[A-Za-z0-9_-]{43}$/.test(target.slice(expected.length - "cfg1_".length))
  ) {
    throw new Error(`${current} points outside ${CONFIGURATION_GENERATIONS}`);
  }
  const absolute = resolve(dirname(current), target);
  if (!absolute.startsWith(`${resolve(infraDir, CONFIGURATION_GENERATIONS)}/`)) {
    throw new Error(`${current} points outside ${CONFIGURATION_GENERATIONS}`);
  }
  safeGenerationTree(absolute);
  return basename(absolute);
}

/** The applied generation's directory, or null before the first render. */
function appliedGenerationDirectory(infraDir: string): string | null {
  const active = currentConfigurationGeneration(infraDir);
  return active ? join(infraDir, CONFIGURATION_GENERATIONS, active) : null;
}

function hasGenerations(infraDir: string): boolean {
  const generations = join(infraDir, CONFIGURATION_GENERATIONS);
  try {
    const metadata = lstatSync(generations);
    const owner = process.geteuid?.() ?? 0;
    if (
      !metadata.isDirectory() ||
      metadata.isSymbolicLink() ||
      metadata.uid !== owner ||
      (metadata.mode & 0o777) !== 0o700
    ) {
      throw new Error(UNSAFE);
    }
    return readdirSync(generations).some((name) => REVISION.test(name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * The enabled services of the applied generation, or null before the first
 * render. A generation directory without a current pointer is an error, not
 * "nothing applied". `ignoredIds` are left out of the generation's selection
 * before it is expanded: services this release retired, which a generation an
 * earlier release rendered still names.
 */
export function readAppliedServiceIds(
  infraDir: string,
  services: readonly LoadedService[],
  options: { ignoredIds?: ReadonlySet<string> } = {},
): ReadonlySet<string> | null {
  const applied = readAppliedServiceSelection(infraDir, services, options);
  if (applied && applied.missingIds.length > 0) {
    throw new Error(`Applied service(s) are not installed: ${applied.missingIds.join(", ")}`);
  }
  return applied?.enabledIds ?? null;
}

/**
 * As `readAppliedServiceIds`, but a selected service that is no longer
 * installed is returned in `missingIds` instead of failing: for the API's
 * registry, which treats the list it is baked with the same way, while a
 * failed extension install is rolled back.
 */
export function readAppliedServiceSelection(
  infraDir: string,
  services: readonly LoadedService[],
  options: { ignoredIds?: ReadonlySet<string> } = {},
): { enabledIds: ReadonlySet<string>; missingIds: string[] } | null {
  const active = currentConfigurationGeneration(infraDir);
  if (!active) {
    if (hasGenerations(infraDir)) {
      throw new Error(`${CONFIGURATION_GENERATIONS} has generations but none is current`);
    }
    return null;
  }
  const selected = readGenerationSelectedRoots(infraDir, active);
  const ignored = options.ignoredIds;
  const expanded = expandServiceSelection(
    [...services],
    ignored ? selected.filter((id) => !ignored.has(id)) : selected,
    { allowMissingSelected: false },
  );
  return { enabledIds: new Set(expanded.enabledIds), missingIds: [...expanded.missingIds] };
}

/** The selection roots a generation was rendered with. */
function readGenerationSelectedRoots(infraDir: string, revisionId: string): string[] {
  const path = join(infraDir, CONFIGURATION_GENERATIONS, revisionId, SERVICE_SELECTION_FILE);
  const metadata = lstatSync(path, { bigint: true });
  const { contents } = readGenerationFile(path, metadata, 64 * 1024, [0o400n, 0o600n]);
  const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(contents)) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== 1) {
    throw new Error(`Malformed applied service selection at ${path}`);
  }
  const selected = (raw as { selected?: unknown }).selected;
  if (!Array.isArray(selected) || selected.some((id) => typeof id !== "string")) {
    throw new Error(`Malformed applied service selection at ${path}`);
  }
  return selected as string[];
}

/** Exact service closure of the frozen generated base. */
export function readAppliedComposeServiceIds(
  infraDir: string,
  expectedRevisionId: string,
): string[] {
  return readAppliedComposeSelection(infraDir, expectedRevisionId).enabledServiceIds;
}

/** Called only under the generation writer, including after an interrupted switch. */
function repairSelectionView(infraDir: string, env?: CommitConfigurationOptions["env"]) {
  const revisionId = currentConfigurationGeneration(infraDir);
  if (!revisionId) return;
  try {
    if (readServiceSelectionView(infraDir).applied.revisionId === revisionId) return;
  } catch {
    // The pair is absent or incomplete.
  }
  publishAppliedSelection(
    infraDir,
    { revisionId, ...readAppliedComposeSelection(infraDir, revisionId) },
    env,
  );
}

function readAppliedComposeSelection(infraDir: string, expectedRevisionId: string) {
  if (currentConfigurationGeneration(infraDir) !== expectedRevisionId)
    throw Error("Configuration revision changed");
  const file = configurationGenerationComposeFile(infraDir, expectedRevisionId),
    metadata = lstatSync(file, { bigint: true });
  const { contents } = readGenerationFile(file, metadata, MAX_GENERATION_BYTES, [0o400n, 0o600n]);
  const parsed = loadYaml(new TextDecoder("utf-8", { fatal: true }).decode(contents), {
    schema: JSON_SCHEMA,
  }) as { services?: unknown } | undefined;
  const value = parsed?.services;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Generated service closure unavailable");
  const ids = Object.keys(value);
  if (ids.length > 256 || !ids.every(isComponentId))
    throw Error("Invalid generated service closure");
  // Only project the generated engine IDs and ports. No arbitrary environment
  // values or Compose definitions cross the agent boundary.
  const api = (value as Record<string, { environment?: Record<string, unknown> }>)[
    CORE_SERVICE_ID.api
  ];
  const seed = api?.environment?.[OSM_QUERY_ENGINES_ENV];
  const osmQueryEngines = parseOsmQueryEngineSeed({
    [OSM_QUERY_ENGINES_ENV]: typeof seed === "string" ? seed : undefined,
  }).filter(({ serviceId }) => ids.includes(serviceId));
  return { enabledServiceIds: ids, osmQueryEngines };
}

function readOwnGenerationFile(path: string, modes: readonly bigint[]): string {
  return readGenerationFile(
    path,
    lstatSync(path, { bigint: true }),
    MAX_GENERATION_BYTES,
    modes,
  ).contents.toString("utf8");
}

/**
 * Service settings and secrets of the applied generation for a host-side render.
 */
export function readAppliedConfiguration(
  infraDir: string,
): Omit<ConfigurationInput, "domain" | "selectedRoots"> {
  const generation = appliedGenerationDirectory(infraDir);
  if (!generation) return { serviceConfigs: [], serviceSecrets: [] };
  return readGenerationInputs(infraDir, generation);
}

type SavedOsmQuerySettings = Pick<
  ConfigurationInput,
  "osmQueryPrimaryEngine" | "osmQueryAllowPublicOverpass"
>;

/** Carry only saved values. Deployment overrides and defaults apply at render time. */
export function savedOsmQuerySettings({
  osmQueryPrimaryEngine,
  osmQueryAllowPublicOverpass,
}: SavedOsmQuerySettings) {
  return {
    ...(osmQueryPrimaryEngine ? { osmQueryPrimaryEngine } : {}),
    ...(osmQueryAllowPublicOverpass !== undefined ? { osmQueryAllowPublicOverpass } : {}),
  };
}

/** The non-secret configuration a generation was rendered from, as it stores it. */
interface ResolvedConfiguration extends SavedOsmQuerySettings {
  recoveryRelease?: z.infer<typeof recoveryReleaseSchema>;
  domain: string;
  serviceConfigs: ConfigurationInput["serviceConfigs"];
  platform?: PlatformConfiguration;
}

/** Reads a generation's resolved configuration, refusing any other format version. */
function parseResolvedConfiguration(text: string): ResolvedConfiguration {
  const value = JSON.parse(text) as Record<string, unknown> | null;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value.version !== RESOLVED_CONFIG_VERSION ||
    typeof value.domain !== "string" ||
    !Array.isArray(value.serviceConfigs)
  )
    throw new Error(
      `${RESOLVED_CONFIG_FILE} is not a version ${RESOLVED_CONFIG_VERSION} resolved configuration`,
    );
  // A v1 generation can name a channel that Admin used to select. Drop it
  // on disk reads only. The host chooses the release for every new render.
  const platform = value.platform;
  if (platform && typeof platform === "object" && "releaseSelector" in platform)
    delete platform.releaseSelector;
  return value as unknown as ResolvedConfiguration;
}

function readGenerationInputs(
  infraDir: string,
  generation: string,
): Omit<ConfigurationInput, "domain" | "selectedRoots"> {
  // Each file is opened without following links and must be this user's
  // own, as the generation's tree was checked.
  const resolved = parseResolvedConfiguration(
    readOwnGenerationFile(join(generation, RESOLVED_CONFIG_FILE), [0o400n, 0o600n]),
  );
  const serviceSecrets: ConfigurationInput["serviceSecrets"] = [];
  // Only carry saved credentials forward. Both host and release renders
  // re-read mounted host values from the current .env, including removals.
  const names = new Set(readGenerationEnvironmentRecord(infraDir, basename(generation)).names);
  const secretsRoot = join(generation, GENERATED_SECRETS_DIRNAME);
  if (existsSync(secretsRoot)) {
    for (const serviceId of readdirSync(secretsRoot).sort()) {
      const values: Record<string, string> = {};
      for (const key of readdirSync(join(secretsRoot, serviceId)).sort()) {
        if (names.has(serviceConfigEnvName(serviceId, key))) continue;
        values[key] = readOwnGenerationFile(join(secretsRoot, serviceId, key), [0o444n]);
      }
      if (Object.keys(values).length) serviceSecrets.push({ serviceId, values });
    }
  }
  const { osmQueryPrimaryEngine, osmQueryAllowPublicOverpass } =
    trustedConfigurationPayloadSchema.shape;
  return {
    serviceConfigs: resolved.serviceConfigs,
    serviceSecrets,
    ...savedOsmQuerySettings({
      osmQueryPrimaryEngine: osmQueryPrimaryEngine.parse(resolved.osmQueryPrimaryEngine),
      osmQueryAllowPublicOverpass: osmQueryAllowPublicOverpass.parse(
        resolved.osmQueryAllowPublicOverpass,
      ),
    }),
    ...(resolved.platform
      ? { platform: platformConfigurationSchema.parse(resolved.platform) }
      : {}),
  };
}

/** Read only non-secret platform metadata, never service secret files. */
export function readAppliedPlatformConfiguration(
  infraDir: string,
): PlatformConfiguration | undefined {
  const active = currentConfigurationGeneration(infraDir);
  if (!active) return undefined;
  const resolved = parseResolvedConfiguration(
    readFileSync(join(infraDir, CONFIGURATION_GENERATIONS, active, RESOLVED_CONFIG_FILE), "utf8"),
  );
  return resolved.platform === undefined
    ? undefined
    : platformConfigurationSchema.parse(resolved.platform);
}

// Mount a directory so atomic file replacements are visible to a running
// container. Never expose the generation tree, which includes service secrets.
function appliedDataPlan(infraDir: string) {
  return join(infraDir, "state/data-manager/applied/plan.json");
}

// Invalidate before moving the pointer. An interrupted switch must never leave
// a previous revision usable. Reapplying even the same generation repairs it.
async function invalidateDataPlan(infraDir: string) {
  const path = appliedDataPlan(infraDir);
  if (!existsSync(path)) return;
  rmSync(path);
  await syncDirectory(dirname(path));
}

async function publishDataPlan(infraDir: string, revisionId: string) {
  const path = appliedDataPlan(infraDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const region = resolvePlatformConfiguration({ saved: readAppliedPlatformConfiguration(infraDir) })
    .values.defaultRegion;
  const plan = JSON.parse(
    readOwnGenerationFile(
      join(infraDir, CONFIGURATION_GENERATIONS, revisionId, GENERATED_HARDLINK_PLAN_FILE),
      [0o400n, 0o600n],
    ),
  );
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeDurable(temporary, JSON.stringify({ revisionId, region, plan }), 0o600);
    renameSync(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    rmSync(temporary, { force: true });
  }
}

export interface GenerationRelease {
  manifest: ReleaseManifest;
  manifestDigest: string;
  /**
   * Registry OCI digest without `sha256:` prefix, as the generation recorded it
   * at commit, else from the release cache; null when neither has it.
   */
  ociDigest: string | null;
}

/** The release cache's registry digest of a release (`sha256:…`), or null. */
function cachedOciDigest(infraDir: string, manifestDigest: string): string | null {
  try {
    return readCachedReleaseOciDigest(infraDir, manifestDigest);
  } catch {
    return null;
  }
}

/** The release a retained generation pins, or null when it runs the manifests' own tags. */
export function readGenerationRelease(
  infraDir: string,
  revisionId: string,
): GenerationRelease | null {
  const directory = dirname(configurationGenerationComposeFile(infraDir, revisionId));
  let raw: string;
  try {
    raw = readOwnGenerationFile(join(directory, RELEASE_MANIFEST_FILE), [0o400n, 0o600n]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  // The pins were checked against the repository configured at commit; they
  // must still share one image prefix.
  const api = (JSON.parse(raw) as { images?: { api?: unknown } })?.images?.api;
  const manifest = parseReleaseManifest(
    raw,
    typeof api === "string" ? api.slice(0, Math.max(0, api.lastIndexOf("/api@"))) : "",
  );
  if (canonicalReleaseManifest(manifest) !== raw) throw new Error(UNSAFE);
  const manifestDigest = releaseManifestDigest(manifest);
  let recorded: string | null;
  try {
    recorded = readOwnGenerationFile(join(directory, RELEASE_OCI_DIGEST_FILE), [0o400n]).trim();
    if (!OCI_DIGEST.test(recorded)) throw new Error(UNSAFE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    recorded = cachedOciDigest(infraDir, manifestDigest);
  }
  return { manifest, manifestDigest, ociDigest: recorded?.slice("sha256:".length) ?? null };
}

const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
/**
 * The local image each service's reference named when the generation was
 * committed, by service id. A pinned reference names its image by digest; a
 * tag can move later, so this is what the generation's containers run. Empty
 * for a generation committed before its images were present.
 */
export function readGenerationImageIds(
  infraDir: string,
  revisionId: string,
): Readonly<Record<string, string>> {
  const directory = dirname(configurationGenerationComposeFile(infraDir, revisionId));
  let raw: string;
  try {
    raw = readOwnGenerationFile(join(directory, GENERATION_IMAGES_FILE), [0o600n]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const images = (JSON.parse(raw) as { images?: unknown }).images;
  if (
    !images ||
    typeof images !== "object" ||
    Array.isArray(images) ||
    Object.values(images).some((id) => typeof id !== "string" || !IMAGE_ID.test(id))
  )
    throw new Error(UNSAFE);
  return images as Record<string, string>;
}

/**
 * The local image id each reference names now, by service id. A reference
 * whose image is not present is left out.
 */
export async function inspectLocalImageIds(
  references: Readonly<Record<string, string>>,
  docker: (args: string[]) => Promise<string>,
): Promise<Record<string, string>> {
  const byReference = new Map<string, string | null>();
  for (const reference of new Set(Object.values(references))) {
    let id: string | null = null;
    try {
      id = (await docker(["image", "inspect", "--format", "{{.Id}}", reference])).trim();
    } catch {
      /* Not present locally. */
    }
    byReference.set(reference, id && IMAGE_ID.test(id) ? id : null);
  }
  const ids: Record<string, string> = {};
  for (const [serviceId, reference] of Object.entries(references)) {
    const id = byReference.get(reference);
    if (id) ids[serviceId] = id;
  }
  return ids;
}

/** The release the applied generation pins, or null. */
export function readAppliedRelease(infraDir: string): GenerationRelease | null {
  const active = currentConfigurationGeneration(infraDir);
  return active ? readGenerationRelease(infraDir, active) : null;
}

const recoveryReleaseSchema = z.object({
  release: z.string().regex(RELEASE_ID_PATTERN),
  manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
});

/** A rollback moves the pointer without changing the generation write order. */
export function readRecoveryRelease(infraDir: string) {
  const active = currentConfigurationGeneration(infraDir);
  if (!active) return null;
  const pinned = readGenerationRelease(infraDir, active);
  if (pinned) return { release: pinned.manifest.release, manifestDigest: pinned.manifestDigest };
  const directory = dirname(configurationGenerationComposeFile(infraDir, active));
  const { recoveryRelease } = parseResolvedConfiguration(
    readOwnGenerationFile(join(directory, RESOLVED_CONFIG_FILE), [0o400n, 0o600n]),
  );
  if (recoveryRelease !== undefined) return recoveryReleaseSchema.parse(recoveryRelease);
  // Older pinless generations did not record the release they cleared.
  for (const id of retainedRevisionIds(infraDir)) {
    const retained = readGenerationRelease(infraDir, id);
    if (retained)
      return { release: retained.manifest.release, manifestDigest: retained.manifestDigest };
  }
  return null;
}

/** The `ops-agent` CLI image recorded for a retained generation, or `"local"`. */
export function readGenerationCliImage(infraDir: string, revisionId: string): string {
  const directory = dirname(configurationGenerationComposeFile(infraDir, revisionId));
  const raw = readOwnGenerationFile(join(directory, GENERATION_CLI_IMAGE_FILE), [0o400n, 0o600n]);
  if (!raw.endsWith("\n")) throw new Error(UNSAFE);
  const value = raw.slice(0, -1);
  if (!CLI_IMAGE_REFERENCE.test(value)) throw new Error(UNSAFE);
  return value;
}

/**
 * The `.env` hash, sorted variable names and effective backup age for a retained generation.
 * Unknown fields written by a later release are ignored.
 */
export function readGenerationEnvironmentRecord(
  infraDir: string,
  revisionId: string,
): GenerationEnvironmentRecord {
  const directory = dirname(configurationGenerationComposeFile(infraDir, revisionId));
  const raw = readOwnGenerationFile(join(directory, GENERATION_ENV_RECORD_FILE), [0o400n, 0o600n]);
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(UNSAFE);
  }
  const parsed = generationEnvironmentRecordSchema.safeParse(value);
  if (!parsed.success) throw new Error(UNSAFE);
  return parsed.data;
}

const generationEngineHoldsSchema = z.object({
  version: z.literal(1),
  holds: z.array(z.object(engineHoldSchema.shape)).max(64),
});

/**
 * The services a retained generation holds at an earlier image; empty for a
 * generation without the record. Unknown fields written by a later release
 * are ignored.
 */
export function readGenerationEngineHolds(infraDir: string, revisionId: string): EngineHold[] {
  const directory = dirname(configurationGenerationComposeFile(infraDir, revisionId));
  let raw: string;
  try {
    raw = readOwnGenerationFile(join(directory, GENERATION_ENGINE_HOLDS_FILE), [0o400n, 0o600n]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(UNSAFE);
  }
  const parsed = generationEngineHoldsSchema.safeParse(value);
  if (!parsed.success) throw new Error(UNSAFE);
  return parsed.data.holds;
}

/**
 * The image reference and the Docker names of the named volumes of each
 * service a retained generation renders, by service id.
 */
export function readGenerationServiceVolumes(
  infraDir: string,
  revisionId: string,
): Record<string, { image: string | null; volumes: string[] }> {
  const file = configurationGenerationComposeFile(infraDir, revisionId);
  return composeServiceVolumes(readOwnGenerationFile(file, [0o400n, 0o600n]));
}

/** Docker volume identities from either a candidate or a retained Compose render. */
export function composeServiceVolumes(
  yaml: string,
): Record<string, { image: string | null; volumes: string[] }> {
  const parsed = loadYaml(yaml, {
    schema: JSON_SCHEMA,
  }) as
    | {
        name?: unknown;
        services?: Record<string, { image?: unknown; volumes?: unknown }>;
        volumes?: Record<string, { name?: unknown } | null>;
      }
    | undefined;
  const project = typeof parsed?.name === "string" ? parsed.name : STACK_PROJECT;
  const declared = parsed?.volumes ?? {};
  const dockerName = (key: string): string | null => {
    if (!Object.hasOwn(declared, key)) return null;
    const name = declared[key]?.name;
    return typeof name === "string" ? name : `${project}_${key}`;
  };
  const services: Record<string, { image: string | null; volumes: string[] }> = {};
  for (const [serviceId, definition] of Object.entries(parsed?.services ?? {})) {
    const entries = Array.isArray(definition?.volumes) ? definition.volumes : [];
    const volumes = entries.flatMap((entry: unknown) => {
      const source =
        typeof entry === "string"
          ? entry.split(":")[0]
          : entry && typeof entry === "object" && (entry as { type?: unknown }).type === "volume"
            ? (entry as { source?: unknown }).source
            : undefined;
      const name = typeof source === "string" ? dockerName(source) : null;
      return name === null ? [] : [name];
    });
    services[serviceId] = {
      image: typeof definition?.image === "string" ? definition.image : null,
      volumes: [...new Set(volumes)],
    };
  }
  return services;
}

/** Reports whether `infra/docker/.env` changed since a generation and which variable names were added or removed. */
export function environmentDifference(infraDir: string, revisionId: string): EnvironmentDifference {
  const recorded = readGenerationEnvironmentRecord(infraDir, revisionId);
  const current = measureDeploymentEnvironment(infraDir);
  const recordedNames = new Set(recorded.names);
  const currentNames = new Set(current.names);
  return {
    changed: recorded.sha256 !== current.sha256,
    added: current.names.filter((name) => !recordedNames.has(name)),
    removed: recorded.names.filter((name) => !currentNames.has(name)),
  };
}

/** Complete generation directories, newest rendered configuration first. */
export function retainedRevisionIds(infraDir: string): string[] {
  const generations = join(infraDir, CONFIGURATION_GENERATIONS);
  return readdirSync(generations)
    .filter((name) => REVISION.test(name))
    .map((name) => ({
      name,
      writtenAt: lstatSync(join(generations, name, RESOLVED_CONFIG_FILE)).mtimeMs,
    }))
    .sort((a, b) => b.writtenAt - a.writtenAt || a.name.localeCompare(b.name))
    .map(({ name }) => name);
}

/**
 * The newest retained generation, other than `revisionId`, that pins a
 * release older than the one it pins (`releaseRelation` is `older`), or null
 * when none is retained or `revisionId` pins none: the configuration that was
 * applied with the previous release. A generation of a newer release, such as
 * the one a revert left, is never the target, so this never goes forward.
 * Generations without pins, left by clearing the pin, are skipped. A
 * generation's age is that of its rendered files, which are never written again.
 */
export function readPreviousReleaseGeneration(infraDir: string, revisionId: string): string | null {
  const current = readGenerationRelease(infraDir, revisionId);
  if (!current) return null;
  for (const name of retainedRevisionIds(infraDir)) {
    if (name === revisionId) continue;
    const other = readGenerationRelease(infraDir, name);
    if (other && releaseRelation(current, other) === "older") return name;
  }
  return null;
}

/**
 * What a retained generation was rendered from: its domain, configuration,
 * secrets, selection and release, to render it again.
 */
export function readGenerationConfiguration(
  infraDir: string,
  revisionId: string,
): ConfigurationInput & { release: ReleaseManifest | null } {
  const directory = dirname(configurationGenerationComposeFile(infraDir, revisionId));
  const { domain } = parseResolvedConfiguration(
    readOwnGenerationFile(join(directory, RESOLVED_CONFIG_FILE), [0o400n, 0o600n]),
  );
  const selection = JSON.parse(
    readOwnGenerationFile(join(directory, SERVICE_SELECTION_FILE), [0o400n, 0o600n]),
  ) as { selected?: unknown };
  if (!Array.isArray(selection.selected) || selection.selected.some((id) => typeof id !== "string"))
    throw new Error(UNSAFE);
  return {
    ...readGenerationInputs(infraDir, directory),
    domain,
    selectedRoots: selection.selected as string[],
    release: readGenerationRelease(infraDir, revisionId)?.manifest ?? null,
  };
}

/** Call under writer ownership so the pointer and its projections are one observation.
 * Read only the non-secret deployment file. Service secrets stay on the host.
 */
export function inspectAppliedConfiguration(
  infraDir: string,
): OpsResultFor<"configuration.inspect"> {
  const revisionId = currentConfigurationGeneration(infraDir);
  if (revisionId === null) return { revisionId };
  const resolved = parseResolvedConfiguration(
    readOwnGenerationFile(
      join(infraDir, CONFIGURATION_GENERATIONS, revisionId, RESOLVED_CONFIG_FILE),
      [0o400n, 0o600n],
    ),
  );
  return {
    revisionId,
    ...(resolved.platform
      ? { platform: platformConfigurationSchema.parse(resolved.platform) }
      : {}),
  };
}

/**
 * Create the generations directory, drop interrupted writes and prune old
 * generations. The applied generation is never pruned.
 */
export async function initializeConfigurationGenerations(infraDir: string): Promise<void> {
  return withConfigurationGenerationWriter(infraDir, async () => {
    await initializeOwnedConfigurationGenerations(infraDir);
    repairSelectionView(infraDir);
  });
}

const RETAINED_GENERATIONS = `${CONFIGURATION_DIRECTORY}/.owned-service-generations.json`;
interface GenerationRetention {
  conservative: string[];
  containers: Record<string, string[]>;
}
function readGenerationRetention(infraDir: string): GenerationRetention {
  const path = join(infraDir, RETAINED_GENERATIONS);
  try {
    const metadata = lstatSync(path, { bigint: true });
    const { contents } = readGenerationFile(path, metadata, 64 * 1024, [0o600n]);
    const raw = JSON.parse(contents.toString("utf8")) as GenerationRetention;
    if (
      !raw ||
      Object.keys(raw).sort().join(",") !== "conservative,containers" ||
      !Array.isArray(raw.conservative) ||
      !raw.containers ||
      typeof raw.containers !== "object" ||
      Array.isArray(raw.containers)
    )
      throw new Error(UNSAFE);
    const values = Object.values(raw.containers);
    if (
      Object.keys(raw.containers).length > 256 ||
      Object.keys(raw.containers).some((id) => !/^[a-f0-9]{64}$/.test(id)) ||
      values.some((ids) => !Array.isArray(ids) || ids.length > 256)
    )
      throw new Error(UNSAFE);
    const revisions = [...raw.conservative, ...values.flat()];
    if (
      revisions.length > 512 ||
      revisions.some((id) => typeof id !== "string" || !REVISION.test(id)) ||
      new Set(revisions).size > 256
    )
      throw new Error(UNSAFE);
    return raw;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // No ownership observation is recorded yet. Startup and host-only
      // renders must not prune generations that running containers may use.
      const generations = join(infraDir, CONFIGURATION_GENERATIONS);
      let entries: string[];
      try {
        const stat = lstatSync(generations);
        if (
          !stat.isDirectory() ||
          stat.isSymbolicLink() ||
          stat.uid !== (process.geteuid?.() ?? 0) ||
          (stat.mode & 0o777) !== 0o700
        )
          throw new Error(UNSAFE);
        entries = readdirSync(generations).filter((name) => REVISION.test(name));
      } catch (missing) {
        if ((missing as NodeJS.ErrnoException).code === "ENOENT")
          return { conservative: [], containers: {} };
        throw missing;
      }
      if (entries.length > 256) throw new Error(UNSAFE);
      for (const revision of entries) configurationGenerationComposeFile(infraDir, revision);
      return { conservative: entries, containers: {} };
    }
    throw error;
  }
}
/** The generations retention keeps, or null when every generation must be kept. */
function retainedConfigurationGenerations(infraDir: string): Set<string> | null {
  const retained = readGenerationRetention(infraDir);
  const updates = releaseUpdateGenerations(infraDir);
  if (updates === null) return null;
  return new Set([
    ...retained.conservative,
    ...Object.values(retained.containers).flat(),
    ...updates,
  ]);
}

async function retainConfigurationGenerations(
  infraDir: string,
  owned?: CommitConfigurationOptions["ownedServiceGenerations"],
  observed?: readonly string[],
): Promise<void> {
  const previous = readGenerationRetention(infraDir);
  let retained = previous;
  if (owned) {
    if (
      owned.length > 256 ||
      new Set(owned.map((entry) => entry.containerId)).size !== owned.length
    )
      throw new Error(UNSAFE);
    if (
      observed &&
      (observed.length > 256 ||
        observed.some((id) => !/^[a-f0-9]{64}$/.test(id)) ||
        new Set(observed).size !== observed.length)
    )
      throw new Error(UNSAFE);
    // A missing verified claim is not evidence of cleanup. Retain previously
    // owned IDs still observed by Docker even when their image/provenance no longer verifies.
    const containers: Record<string, string[]> = Object.fromEntries(
      Object.entries(previous.containers).filter(([id]) => !observed || observed.includes(id)),
    );
    for (const entry of owned) {
      if (
        !/^[a-f0-9]{64}$/.test(entry.containerId) ||
        entry.revisionIds.some((id) => !REVISION.test(id))
      )
        throw new Error(UNSAFE);
      // Labels on a live immutable Docker ID do not change, so the first
      // recorded generation of a container stays its generation.
      containers[entry.containerId] = previous.containers[entry.containerId] ?? [
        ...new Set(entry.revisionIds),
      ];
    }
    // Generations applied by CLI renders have no per-container attribution.
    // Only a complete empty inventory proves that conservative group is unused.
    retained = { conservative: observed?.length === 0 ? [] : previous.conservative, containers };
  } else {
    const active = currentConfigurationGeneration(infraDir);
    if (active)
      retained = { ...previous, conservative: [...new Set([...previous.conservative, active])] };
  }
  if (new Set([...retained.conservative, ...Object.values(retained.containers).flat()]).size > 256)
    throw new Error(UNSAFE);
  const encoded = `${JSON.stringify(retained)}\n`;
  if (
    [...retained.conservative, ...Object.values(retained.containers).flat()].length > 512 ||
    Buffer.byteLength(encoded) > 64 * 1024
  )
    throw new Error(UNSAFE);
  const path = join(infraDir, RETAINED_GENERATIONS);
  // The generation writer is exclusive. A fixed staging name bounds crash leftovers.
  const temporary = `${path}.tmp`;
  try {
    const stat = lstatSync(temporary);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.uid !== (process.geteuid?.() ?? 0) ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.size > 64 * 1024
    )
      throw new Error(UNSAFE);
    rmSync(temporary);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    await writeDurable(temporary, encoded, 0o600);
    renameSync(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Validate a retained generation with the same filesystem rules as the active pointer. */
export function configurationGenerationComposeFile(infraDir: string, revisionId: string): string {
  if (!REVISION.test(revisionId)) throw new Error(UNSAFE);
  const generations = join(infraDir, CONFIGURATION_GENERATIONS);
  const root = lstatSync(generations);
  if (
    !root.isDirectory() ||
    root.isSymbolicLink() ||
    root.uid !== (process.geteuid?.() ?? 0) ||
    (root.mode & 0o777) !== 0o700
  )
    throw new Error(UNSAFE);
  const path = join(generations, revisionId);
  safeGenerationTree(path);
  return join(path, GENERATED_COMPOSE_FILE);
}

function ensureConfigurationGenerationBase(infraDir: string, revisionId: string): boolean {
  try {
    readConfigurationGenerationBase(infraDir, revisionId);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  symlinkSync(`generations/${revisionId}`, configurationGenerationBasePath(infraDir, revisionId));
  readConfigurationGenerationBase(infraDir, revisionId);
  return true;
}

async function initializeOwnedConfigurationGenerations(infraDir: string): Promise<void> {
  const generations = join(infraDir, CONFIGURATION_GENERATIONS);
  try {
    lstatSync(generations);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    mkdirSync(generations, { mode: 0o700 });
  }
  const generationRoot = lstatSync(generations);
  const owner = process.geteuid?.() ?? 0;
  if (
    !generationRoot.isDirectory() ||
    generationRoot.isSymbolicLink() ||
    generationRoot.uid !== owner ||
    (generationRoot.mode & 0o777) !== 0o700
  ) {
    throw new Error(
      `${generations} must be a 0700 directory owned by uid ${owner} (it is uid ${generationRoot.uid}); render as the user the stack runs as`,
    );
  }
  const active = currentConfigurationGeneration(infraDir);
  const entries = readdirSync(generations, { withFileTypes: true });
  if (entries.length > MAX_GENERATIONS + 256 + 8)
    throw new Error(`${generations} has too many entries`);
  const temporaryPaths: string[] = [];
  const complete: Array<{ name: string; path: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    const path = join(generations, entry.name);
    if (/^\.cfg1_[A-Za-z0-9_-]{43}\.[a-f0-9]{32}\.tmp$/.test(entry.name)) {
      safeGenerationTree(path);
      temporaryPaths.push(path);
      continue;
    }
    if (!REVISION.test(entry.name))
      throw new Error(`Unexpected entry in ${generations}: ${entry.name}`);
    safeGenerationTree(path);
    complete.push({ name: entry.name, path, mtimeMs: lstatSync(path).mtimeMs });
  }
  const pointerTemporaries: string[] = [];
  const generationBases: { revisionId: string; path: string }[] = [];
  const pointerDirectory = dirname(join(infraDir, CURRENT_CONFIGURATION));
  const pointerName = new RegExp(`^\\.${basename(CURRENT_CONFIGURATION)}\\.[a-f0-9]{32}\\.tmp$`);
  const targetName = new RegExp(`^${pointerTarget("cfg1_")}[A-Za-z0-9_-]{43}$`);
  for (const entry of readdirSync(pointerDirectory, { withFileTypes: true })) {
    if (entry.name.startsWith(basename(CONFIGURATION_GENERATION_BASE_PREFIX))) {
      const revisionId = entry.name.slice(basename(CONFIGURATION_GENERATION_BASE_PREFIX).length);
      generationBases.push({
        revisionId,
        path: readConfigurationGenerationBase(infraDir, revisionId),
      });
      continue;
    }
    if (!pointerName.test(entry.name)) continue;
    const path = join(pointerDirectory, entry.name);
    const stats = lstatSync(path);
    if (!stats.isSymbolicLink() || stats.uid !== owner) throw new Error(UNSAFE);
    if (!targetName.test(readlinkSync(path))) throw new Error(UNSAFE);
    pointerTemporaries.push(path);
  }
  for (const path of [...temporaryPaths, ...pointerTemporaries]) rmSync(path, { recursive: true });
  if (temporaryPaths.length > 0) await syncDirectory(generations);
  if (pointerTemporaries.length > 0) await syncDirectory(pointerDirectory);
  // Keep space for the next generation and prune only after every existing
  // entry has passed validation.
  // An update record that cannot be read may name any generation: nothing is pruned.
  const retained = retainedConfigurationGenerations(infraDir);
  const removable = complete
    .filter((entry) => retained !== null && entry.name !== active && !retained.has(entry.name))
    .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  let retainedCount = complete.length;
  while (retainedCount > MAX_GENERATIONS - 1) {
    const oldest = removable.shift();
    if (!oldest) break;
    rmSync(oldest.path, { recursive: true });
    retainedCount -= 1;
  }
  if (complete.some((entry) => !existsSync(entry.path))) await syncDirectory(generations);
  let basesChanged = false;
  for (const base of generationBases) {
    if (!existsSync(join(generations, base.revisionId))) {
      rmSync(base.path);
      basesChanged = true;
    }
  }
  for (const entry of complete)
    if (existsSync(entry.path))
      basesChanged = ensureConfigurationGenerationBase(infraDir, entry.name) || basesChanged;
  if (basesChanged) await syncDirectory(pointerDirectory);
  if (active && !existsSync(join(generations, active))) {
    throw new Error(`The applied generation ${active} is missing`);
  }
}

/**
 * The host path of a release file of `serviceId` as the applied generation
 * mounts it, for a build that must read the same bytes (OTP, Pelias).
 */
export function appliedServiceFile(infraDir: string, serviceId: string, path: string): string {
  const revisionId = currentConfigurationGeneration(infraDir);
  return appliedServiceFilePath(
    infraDir,
    revisionId ? join(infraDir, CONFIGURATION_GENERATIONS, revisionId) : null,
    serviceId,
    path,
  );
}

/** `<serviceId>/<hash>` of every service-file tree a retained generation records. */
function recordedServiceFileTrees(infraDir: string): Set<string> {
  const generations = join(infraDir, CONFIGURATION_GENERATIONS);
  const recorded = new Set<string>();
  for (const name of readdirSync(generations)) {
    if (!REVISION.test(name)) continue;
    for (const [serviceId, hash] of readGenerationServiceFiles(join(generations, name)) ?? []) {
      recorded.add(`${serviceId}/${hash}`);
    }
  }
  return recorded;
}

/** Traefik's routes for the enabled first-party services. */
function renderStackRoutes(enabled: readonly LoadedService[], context: RenderContext): string {
  const traefik = renderTraefikDynamicConfiguration(
    enabled.filter((service) => service.isBuiltIn).map((service) => service.manifest),
    {
      domain: context.domain,
      resolveProxyHost: (manifest) => resolveProxyHost(manifest, context),
    },
  );
  return renderTraefikDynamicYaml(traefik);
}

/** The directory of the update status the release helper writes and the web app reads. */
const UPDATE_STATUS_BIND_SOURCE = "@infra:state/web";

/**
 * Files outside the generation that follow it: Traefik's dynamic directory,
 * with `routes`, the writable copies of files their containers rewrite, the
 * writable data directories Compose would otherwise create as root, and the
 * update status directory. Returns what render reports about them.
 */
function writeStackFiles(
  infraDir: string,
  enabled: readonly LoadedService[],
  routes: string,
  serviceFiles: ResolvedServiceFiles,
  writableBindDirs: readonly string[],
): string[] {
  // Traefik watches its dynamic directory, so every file there is replaced,
  // never rewritten in place.
  writeTraefikDynamicDirectory(infraDir, serviceFiles.traefik.dynamic, routes);
  const regolIndex = resolve(infraDir, "data/regol-server");
  for (const dir of writableBindDirs) {
    if (dir === regolIndex) {
      // Only the index is private. A recursive 0700 mkdir could also hide
      // the shared data root from services running under other UIDs.
      mkdirSync(dirname(dir), { recursive: true });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } else {
      mkdirSync(dir, { recursive: true });
    }
  }
  // Compose would create a missing directory as root, and the release helper,
  // running as the deployment's user, could not write the status into it. The
  // web container reads it as another uid, so it stays readable by all.
  const problems: string[] = [];
  if (
    enabled.some((service) =>
      service.manifest.bindMounts?.some((mount) => mount.source === UPDATE_STATUS_BIND_SOURCE),
    )
  ) {
    const statusDirectory = join(infraDir, "state", "web");
    try {
      mkdirSync(statusDirectory, { recursive: true, mode: 0o755 });
      chmodSync(statusDirectory, 0o755);
    } catch (error) {
      problems.push(
        `The update status directory ${statusDirectory} could not be prepared: ${(error as Error).message}`,
      );
    }
  }
  const enabledIds = new Set(enabled.map((service) => service.manifest.id));
  return [
    ...problems,
    ...seedWritableCopies(
      infraDir,
      serviceFiles.writableCopies.filter((seed) => enabledIds.has(seed.serviceId)),
    ),
  ];
}

export type RenderConfigurationOptions = Pick<
  CommitConfigurationOptions,
  | "infraDir"
  | "services"
  | "integrationSchemas"
  | "input"
  | "allowMissingSelected"
  | "releaseServiceFiles"
  | "release"
  | "env"
> & {
  /** The host's path of `infraDir`, when the caller sees it elsewhere (`RenderContext.checkoutInfraDir`). */
  checkoutInfraDir?: string;
  /**
   * The extensions network's subnet, for a caller that cannot read `.env`
   * (the API's preview passes the subnet it was itself rendered with). Read
   * from `infraDir/.env` otherwise.
   */
  extensionsSubnet?: string;
  /** The API preview sees its rendered override, or an empty string when unset. */
  osmQueryPrimaryEngineOverride?: string;
  osmQueryAllowPublicOverpassOverride?: string;
};

/**
 * The version a release reports, for example in the `created_by` tag of an
 * OSM changeset: its product version, or else its release id. A value
 * `OPENMAPX_VERSION` would refuse is not used.
 */
function releaseReportedVersion(release: ReleaseManifest): string | undefined {
  const version = release.product?.version ?? release.release;
  return /^[A-Za-z0-9._+-]{1,64}$/.test(version) ? version : undefined;
}

/**
 * The stored secrets with each enabled service's provisioned connection
 * strings, read from the agent's state. A role whose provisioning did not
 * finish fails the commit: the service would start without its database.
 *
 * A state file the agent's checks refuse to read (an operator who copied it
 * back with another owner or mode) affects only the services of its
 * extension: they are omitted from the generation,
 * and a warning names the file, while every other service is committed.
 */
function withProvisionedSecrets(
  infraDir: string,
  stored: ReadonlyMap<string, Record<string, string>>,
  enabled: readonly LoadedService[],
) {
  const secrets = new Map(stored);
  const unreadable: UnreadableRoleState[] = [];
  const provisioned = readProvisionedDatabaseSecrets(infraDir, enabled, unreadable);
  const left = new Set(unreadable.map((entry) => entry.serviceId));
  const warnings = [...new Set(unreadable.map((entry) => entry.extensionId))].map((extensionId) => {
    const entries = unreadable.filter((entry) => entry.extensionId === extensionId);
    const files = [...new Set(entries.map((entry) => `role ${entry.role}, ${entry.file}`))];
    const ids = [...new Set(entries.map((entry) => entry.serviceId))];
    return `The database role state of extension "${extensionId}" cannot be read (${files.join("; ")}), so ${ids.length === 1 ? "service" : "services"} ${ids.join(", ")} ${ids.length === 1 ? "is" : "are"} omitted from Compose; give the file back to the operations agent's user with mode 0600, or provision the extension's roles again`;
  });
  for (const service of enabled) {
    const id = service.manifest.id;
    if (left.has(id)) continue;
    for (const { role, key } of provisionedDatabaseRoles(service)) {
      const value = provisioned.get(id)?.[key];
      if (value === undefined)
        throw new Error(`Database role "${role}" of service "${id}" is not provisioned`);
      secrets.set(id, { ...secrets.get(id), [key]: value });
    }
  }
  return { secrets, warnings, omitted: left };
}

/** Each service's secret keys: the stored ones, then those the platform provisions. */
function renderedSecretKeys(
  stored: ReadonlyMap<string, Record<string, string>>,
  services: readonly LoadedService[],
): Map<string, string[]> {
  const keys = new Map([...stored].map(([id, values]) => [id, Object.keys(values)]));
  for (const service of services) {
    const provisioned = provisionedSecretKeys(service);
    if (provisioned.length === 0) continue;
    const id = service.manifest.id;
    keys.set(id, [...new Set([...(keys.get(id) ?? []), ...provisioned])]);
  }
  return keys;
}

/**
 * What a generation would hold, without writing it: the compose preview and
 * every apply render through here. The release's service files, with the
 * operator's overrides in their place.
 */
export function renderConfiguration(options: RenderConfigurationOptions) {
  const { infraDir, input } = options;
  // Null renders the bundled Traefik; undefined leaves the renderer to read this process's environment.
  const externalProxyNetwork =
    options.env === undefined ? undefined : (readExternalProxyNetwork(options.env) ?? null);
  // Undefined leaves the renderer to read this process's environment as well.
  const containerLogging =
    options.env === undefined ? undefined : readContainerLoggingMode(options.env);
  // Measure the exact file that supplies mounted credentials. Remember only
  // its fingerprint, names and retention policy in the generation metadata.
  const { parsed: hostEnv, ...environment } = measureDeploymentEnvironment(
    infraDir,
    options.services,
  );
  const resolved = resolveInput(
    options.services,
    options.integrationSchemas,
    input,
    options.allowMissingSelected ?? false,
    externalProxyNetwork,
    hostEnv,
  );
  const files = options.releaseServiceFiles ?? releaseServiceFiles(options.services);
  const overrides = readServiceOverrides(infraDir, files);
  const serviceFiles = resolveServiceFiles(options.services, files, overrideOverlay(overrides));
  const release =
    options.release === undefined
      ? (readAppliedRelease(infraDir)?.manifest ?? null)
      : options.release;
  // Read from `.env` on every render, not from this process's environment:
  // the agent's environment is fixed when its container is created, and the
  // network and the API's proxy exclusion must come from this one render.
  const extensionsSubnet =
    options.extensionsSubnet ?? readDeploymentSetting(infraDir, EXTENSIONS_SUBNET_ENV);
  const deploymentSetting = (key: string) =>
    options.env === undefined ? readDeploymentSetting(infraDir, key) : options.env[key];
  const osmSettings = resolveOsmQuerySettings(input, {
    OSM_QUERY_PRIMARY_ENGINE:
      options.osmQueryPrimaryEngineOverride ?? deploymentSetting("OSM_QUERY_PRIMARY_ENGINE"),
    OSM_QUERY_ALLOW_PUBLIC_OVERPASS:
      options.osmQueryAllowPublicOverpassOverride ??
      deploymentSetting("OSM_QUERY_ALLOW_PUBLIC_OVERPASS"),
  });
  const context: RenderContext = {
    ...(release
      ? {
          releasePins: {
            images: releaseServiceImages(release),
            version: releaseReportedVersion(release),
          },
        }
      : {}),
    domain: input.domain,
    ...osmSettings,
    ...(input.platform
      ? {
          platform: input.platform,
          platformValues: resolvePlatformConfiguration({
            saved: input.platform,
            overrides: { domain: input.domain },
          }).values,
        }
      : {}),
    // Runtime supplies a fixed generation alias at this same directory depth.
    // Keep these bytes compatible with existing current/retained generations.
    composeOutDir: join(infraDir, CURRENT_CONFIGURATION),
    infraDir,
    ...(options.checkoutInfraDir ? { checkoutInfraDir: options.checkoutInfraDir } : {}),
    ...(extensionsSubnet === undefined ? {} : { extensionsSubnet }),
    ...(externalProxyNetwork === undefined ? {} : { externalProxyNetwork }),
    ...(containerLogging === undefined ? {} : { containerLogging }),
    allServices: resolved.allServices,
    resolvedServiceConfigs: resolved.serviceConfigs,
    serviceConfigEnvKeys: resolved.serviceConfigEnvKeys,
    serviceSecretKeys: renderedSecretKeys(resolved.serviceSecrets, resolved.allServices),
    serviceFileSource: (serviceId, path) => {
      const tree = serviceFiles.trees.get(serviceId);
      return tree
        ? pathInServiceFileTree(tree, serviceFileTreePath(infraDir, serviceId, tree.hash), path)
        : undefined;
    },
  };
  return {
    resolved,
    environment,
    context,
    rendered: renderCompose(resolved.enabled, context),
    serviceFiles,
    overrides,
    release,
  };
}

/**
 * Render a generation from the manifests and `input`, make it the applied one
 * and bring the files that follow it up to date. The CLI and the ops-agent
 * both apply configuration through here.
 */
export async function commitConfigurationGeneration(
  options: CommitConfigurationOptions,
): Promise<CommittedConfiguration> {
  return withConfigurationGenerationWriter(
    options.infraDir,
    (writer) => writer.commit(options),
    options.signal,
  );
}

/**
 * The Traefik dynamic files a generation's commit published, by name, and its
 * routes; null for a generation committed before they were kept.
 */
function readGenerationTraefikDynamic(
  infraDir: string,
  revisionId: string,
): { files: Map<string, Buffer>; routes: Buffer } | null {
  // Validates the generation tree: owned, private, no links.
  const directory = join(
    dirname(configurationGenerationComposeFile(infraDir, revisionId)),
    TRAEFIK_DYNAMIC_GENERATION_DIRECTORY,
  );
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const files = new Map<string, Buffer>();
  let routes: Buffer | undefined;
  for (const name of names) {
    if (!TRAEFIK_DYNAMIC_FILE_NAME.test(name)) throw new Error(UNSAFE);
    const path = join(directory, name);
    const { contents } = readGenerationFile(
      path,
      lstatSync(path, { bigint: true }),
      MAX_GENERATION_BYTES,
      [0o400n, 0o600n],
    );
    if (name === TRAEFIK_ROUTES_FILE) routes = contents;
    else files.set(name, contents);
  }
  if (!routes)
    throw new Error(`Generation ${revisionId} keeps Traefik dynamic files without routes`);
  return { files, routes };
}

/**
 * Moves `current` to a retained generation, writes its applied roots back to
 * service-selection.json unless OPENMAPX_ENABLED_SERVICES sets the selection,
 * and republishes the Traefik dynamic files its commit published from the
 * release, and its routes, byte for byte. The files the operator's overrides
 * supply now (`auth.yml`) stay exactly as they are: neither replaced by an
 * older copy nor removed because the generation lacks them. Renders nothing,
 * so every recreate afterwards uses the bytes that generation ran with. A
 * generation committed before its dynamic files were kept leaves the dynamic
 * directory as it is: `routesRestored` is false. Running it again after an
 * interruption reaches the same state. With `expectedCurrentRevisionId`, it
 * changes nothing and throws {@link ConfigurationGenerationConflictError}
 * unless `current` names that generation, checked under the writer lock.
 */
export async function makeGenerationCurrent(
  infraDir: string,
  revisionId: string,
  options: {
    expectedCurrentRevisionId?: string | null;
    /** Preserve separately saved roots while repairing a switch under an existing writer. */
    desiredSelection?: DesiredSelection;
    /** Complete the post-pointer work for the interrupted extension switch only. */
    finishStack?: Pick<CommitConfigurationOptions, "services" | "releaseServiceFiles">;
    writer?: ConfigurationGenerationWriter;
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<{ previousRevisionId: string | null; routesRestored: boolean }> {
  let switched: string[] | undefined;
  const switchGeneration = async () => {
    // Switching would start an old generation and overwrite the kit's selection.
    assertNoRestoreInProgress(infraDir);
    // Validates the name and that the generation is still retained under generations/.
    configurationGenerationComposeFile(infraDir, revisionId);
    if (options.expectedCurrentRevisionId !== undefined) {
      const current = currentConfigurationGeneration(infraDir);
      // Thrown once the writer is released, so the caller sees the conflict itself.
      if (current !== options.expectedCurrentRevisionId) return { conflict: current };
    }
    const roots = readGenerationSelectedRoots(infraDir, revisionId);
    const dynamic = readGenerationTraefikDynamic(infraDir, revisionId);
    const operatorDynamic = dynamic ? readTraefikDynamicOverrideNames(infraDir) : new Set<string>();
    if (ensureConfigurationGenerationBase(infraDir, revisionId))
      await syncDirectory(dirname(configurationGenerationBasePath(infraDir, revisionId)));
    const previousRevisionId = currentConfigurationGeneration(infraDir);
    if (previousRevisionId !== revisionId) {
      const enabled = Object.keys(readGenerationServiceVolumes(infraDir, revisionId));
      const pointer = join(infraDir, CURRENT_CONFIGURATION);
      const nonce = randomUUID().replaceAll("-", "");
      const pointerTemporary = join(dirname(pointer), `.${basename(pointer)}.${nonce}.tmp`);
      invalidateAppliedSelection(infraDir);
      await invalidateDataPlan(infraDir);
      symlinkSync(pointerTarget(revisionId), pointerTemporary);
      try {
        renameSync(pointerTemporary, pointer);
        switched = enabled;
      } catch (error) {
        rmSync(pointerTemporary, { force: true });
        throw error;
      }
      await syncDirectory(dirname(pointer));
    }
    await publishDataPlan(infraDir, revisionId);
    if (!parseServiceIdList((options.env ?? process.env)[SERVICE_SELECTION_ENV]))
      if (options.desiredSelection?.source === "default") removeServiceSelectionFile(infraDir);
      else writeServiceSelectionFile(infraDir, options.desiredSelection?.roots ?? roots);
    publishAppliedSelection(
      infraDir,
      { revisionId, ...readAppliedComposeSelection(infraDir, revisionId) },
      options.env,
    );
    if (options.finishStack && dynamic) {
      const input = readGenerationConfiguration(infraDir, revisionId);
      const release =
        options.finishStack.releaseServiceFiles ??
        releaseServiceFiles(options.finishStack.services);
      const { serviceFiles, overrides, resolved, rendered } = renderConfiguration({
        infraDir,
        services: options.finishStack.services,
        input,
        release: input.release,
        releaseServiceFiles: release,
        allowMissingSelected: options.desiredSelection?.source === "default",
      });
      const expected = readOwnGenerationFile(
        join(dirname(configurationGenerationComposeFile(infraDir, revisionId)), OVERRIDE_INPUTS),
        [0o400n, 0o600n],
      );
      if (
        serializeOverrideInputs(serviceFiles, overrides, new Set(resolved.enabledIdsOrdered)) !==
        expected
      )
        throw Error("Service overrides changed since the extension generation was committed");
      staleOverrides(infraDir, overrides, { record: true });
      const problems = writeStackFiles(
        infraDir,
        resolved.enabled,
        dynamic.routes.toString("utf8"),
        serviceFiles,
        rendered.writableBindDirs ?? [],
      );
      if (problems.length) throw Error(problems.join("\n"));
    } else if (dynamic)
      writeTraefikDynamicDirectory(infraDir, dynamic.files, dynamic.routes, operatorDynamic);
    return { previousRevisionId, routesRestored: dynamic !== null };
  };
  if (options.writer) assertConfigurationGenerationWriter(options.writer);
  const result = await (options.writer
    ? switchGeneration()
    : withConfigurationGenerationWriter(infraDir, switchGeneration, undefined, options.env)
  ).catch((error: unknown) => {
    if (!switched) throw error;
    throw new ConfigurationGenerationError(
      {
        outcome: "committed",
        revisionId,
        enabledServiceIds: switched,
        followUp: "failed",
        cleanupFailed: error instanceof ConfigurationGenerationError && error.result.cleanupFailed,
      },
      error,
    );
  });
  if ("conflict" in result) throw new ConfigurationGenerationConflictError(result.conflict ?? null);
  return result;
}

async function commitOwnedConfigurationGeneration(
  options: CommitConfigurationOptions,
): Promise<CommittedConfiguration> {
  if (
    options.expectedCurrentRevisionId !== undefined &&
    options.expectedCurrentRevisionId !== null &&
    !REVISION.test(options.expectedCurrentRevisionId)
  )
    throw new Error("Bad expected current generation");
  options.signal?.throwIfAborted();
  const { infraDir } = options;
  assertNoRestoreInProgress(
    infraDir,
    options.restoreInstanceRunId === undefined ? {} : { runId: options.restoreInstanceRunId },
  );
  ensureTraefikDynamicDirectory(infraDir);
  const release = options.releaseServiceFiles ?? releaseServiceFiles(options.services);
  const rendered = renderConfiguration({ ...options, releaseServiceFiles: release });
  // Compose reads the deployment file even if the agent predates an edit.
  // Resolve only retention here. The render already validated any overrides.
  const { sha256, names, hostRetention } = rendered.environment;
  const newDays = hostBackupRetentionDays(
    sha256 === null ? (options.env ?? process.env) : { RETENTION_BACKUP_DAYS: hostRetention },
  );
  // Validate the previous projection even though it cannot own retention.
  readAppliedPlatformConfiguration(infraDir);
  const current = currentConfigurationGeneration(infraDir);
  const previous = current === null ? null : readGenerationEnvironmentRecord(infraDir, current);
  const oldDays = previous?.backupRetentionDays ?? newDays;
  // An unchanged deployment file cannot have produced two different limits.
  if (sha256 !== null && previous?.sha256 === sha256 && oldDays !== newDays)
    throw new Error(UNSAFE);
  if (
    oldDays !== newDays &&
    options.expectedCurrentRevisionId !== undefined &&
    options.expectedCurrentRevisionId !== current
  )
    throw new ConfigurationGenerationError({
      outcome: "not_committed",
      reason: "conflict",
      currentRevisionId: current,
      cleanupFailed: false,
    });
  return withBackupRetentionPolicyChange(infraDir, oldDays, newDays, () =>
    commitOwnedConfigurationFiles(options, rendered, release, {
      version: 1,
      sha256,
      names,
      backupRetentionDays: newDays,
    }),
  );
}
async function commitOwnedConfigurationFiles(
  options: CommitConfigurationOptions,
  prepared: ReturnType<typeof renderConfiguration>,
  release: ReleaseServiceFiles,
  environmentRecord: GenerationEnvironmentRecord,
): Promise<CommittedConfiguration> {
  const { infraDir, input } = options;
  const { serviceFiles, overrides, release: pinned } = prepared;
  const recoveryRelease = pinned ? null : readRecoveryRelease(infraDir);
  let { resolved, context, rendered } = prepared;
  const {
    secrets,
    warnings: secretWarnings,
    omitted,
  } = withProvisionedSecrets(infraDir, resolved.serviceSecrets, resolved.enabled);
  if (omitted.size) {
    // Keep the desired selection intact. The applied roots must expand to the
    // same services as Compose, with no dangling depends_on entries.
    const selectedRoots = resolved.appliedRoots.filter((root) => {
      const closure = expandServiceSelection(resolved.allServices, [root], {
        externalProxyNetwork: context.externalProxyNetwork,
      });
      return !closure.enabledIdsOrdered.some((id) => omitted.has(id));
    });
    resolved = resolveInput(
      options.services,
      options.integrationSchemas,
      {
        ...input,
        selectedRoots,
        serviceSecrets: Array.from(resolved.serviceSecrets, ([serviceId, values]) => ({
          serviceId,
          values,
        })),
      },
      false,
      context.externalProxyNetwork,
      {},
    );
    const keys = new Map(context.serviceSecretKeys);
    for (const id of omitted) keys.delete(id);
    context = { ...context, allServices: resolved.allServices, serviceSecretKeys: keys };
    rendered = renderCompose(resolved.enabled, context);
  }
  const generations = join(infraDir, CONFIGURATION_GENERATIONS);
  await retainConfigurationGenerations(
    infraDir,
    options.ownedServiceGenerations,
    options.observedServiceContainerIds,
  );
  await initializeOwnedConfigurationGenerations(infraDir);
  const nonce = randomUUID().replaceAll("-", "");
  const placeholder = options.revisionId ?? `cfg1_${"0".repeat(43)}`;
  if (!REVISION.test(placeholder)) throw new Error(`Bad generation name ${placeholder}`);
  let temporary: string | undefined = join(generations, `.${placeholder}.${nonce}.tmp`);
  let committed: CommittedConfiguration | undefined;
  let failure: unknown;
  let cleanupFailed = false;
  try {
    mkdirSync(temporary, { mode: 0o700 });
    await writeDurable(join(temporary, GENERATED_COMPOSE_FILE), rendered.composeYaml, 0o600);
    await writeDurable(
      join(temporary, GENERATED_HARDLINK_PLAN_FILE),
      `${JSON.stringify(rendered.hardlinkPlan, null, 2)}\n`,
      0o600,
    );
    await writeDurable(
      join(temporary, SERVICE_SELECTION_FILE),
      `${JSON.stringify({ selected: resolved.appliedRoots }, null, 2)}\n`,
      0o600,
    );
    await writeDurable(
      join(temporary, RESOLVED_CONFIG_FILE),
      `${JSON.stringify({
        version: RESOLVED_CONFIG_VERSION,
        ...(recoveryRelease ? { recoveryRelease } : {}),
        domain: input.domain,
        ...savedOsmQuerySettings(input),
        serviceConfigs: input.serviceConfigs,
        ...(input.platform ? { platform: platformConfigurationSchema.parse(input.platform) } : {}),
      })}\n`,
      0o600,
    );
    if (pinned) {
      await writeDurable(
        join(temporary, RELEASE_MANIFEST_FILE),
        canonicalReleaseManifest(pinned),
        0o600,
      );
      // Kept with the generation: the release cache drops older releases' digests.
      const ociDigest =
        options.releaseOciDigest === undefined
          ? cachedOciDigest(infraDir, releaseManifestDigest(pinned))
          : options.releaseOciDigest;
      if (ociDigest !== null) {
        if (!OCI_DIGEST.test(ociDigest)) throw new Error("Bad release OCI digest");
        await writeDurable(join(temporary, RELEASE_OCI_DIGEST_FILE), `${ociDigest}\n`, 0o400);
      }
    }
    const cliImage = pinned ? releaseServiceImages(pinned)[CORE_SERVICE_ID.opsAgent] : "local";
    await writeDurable(join(temporary, GENERATION_CLI_IMAGE_FILE), `${cliImage}\n`, 0o400);
    await writeDurable(
      join(temporary, GENERATION_ENV_RECORD_FILE),
      `${JSON.stringify(environmentRecord, null, 2)}\n`,
      0o400,
    );
    if (options.engineHolds) {
      const holds = options.engineHolds.map((hold) => engineHoldSchema.parse(hold));
      await writeDurable(
        join(temporary, GENERATION_ENGINE_HOLDS_FILE),
        `${JSON.stringify({ version: 1, holds }, null, 2)}\n`,
        0o400,
      );
    }
    if (options.imageIds) {
      const composed =
        (
          loadYaml(rendered.composeYaml, { schema: JSON_SCHEMA }) as {
            services?: Record<string, { image?: unknown }>;
          }
        )?.services ?? {};
      const references = Object.fromEntries(
        resolved.enabled.flatMap((service) => {
          const image = composed[service.manifest.id]?.image;
          return typeof image === "string" ? [[service.manifest.id, image]] : [];
        }),
      );
      const ids = await options.imageIds(references);
      if (
        Object.entries(ids).some(
          ([serviceId, id]) => !Object.hasOwn(references, serviceId) || !IMAGE_ID.test(id),
        )
      )
        throw new Error("Generation image identities do not match its services");
      await writeDurable(
        join(temporary, GENERATION_IMAGES_FILE),
        `${canonicalJson({ images: ids })}\n`,
        0o600,
      );
    }
    // The service files its containers mount, in the store beside the
    // generations; the generation records which trees it uses.
    writeServiceFileTrees(infraDir, serviceFiles.trees.values());
    await writeDurable(
      join(temporary, SERVICE_FILES_GENERATION_FILE),
      serializeGenerationServiceFiles(serviceFiles.trees),
      0o600,
    );
    // A writable copy the generation mounts must be there before it commits;
    // one that is changes after (writeStackFiles).
    const enabledIds = new Set(resolved.enabled.map((service) => service.manifest.id));
    // Bind backups to the operator files this generation actually rendered.
    // Keep only names and hashes here. A rollback must never replay old credentials.
    await writeDurable(
      join(temporary, OVERRIDE_INPUTS),
      serializeOverrideInputs(serviceFiles, overrides, enabledIds),
      0o600,
    );
    seedMissingWritableCopies(
      infraDir,
      serviceFiles.writableCopies.filter((seed) => enabledIds.has(seed.serviceId)),
    );
    // Traefik's static configuration, read once at its start, belongs to the
    // generation; its dynamic directory, which it watches, stays put.
    if (
      resolved.enabled.some(
        (service) => service.isBuiltIn && service.manifest.id === CORE_SERVICE_ID.traefik,
      )
    ) {
      const staticConfiguration = serviceFiles.traefik.staticConfiguration;
      if (!staticConfiguration) {
        throw new ServiceFileError("The release has no services/traefik/config/traefik.yml");
      }
      mkdirSync(join(temporary, dirname(TRAEFIK_STATIC_GENERATION_FILE)), { mode: 0o700 });
      await writeDurable(
        join(temporary, TRAEFIK_STATIC_GENERATION_FILE),
        staticConfiguration,
        0o400,
      );
      await syncDirectory(join(temporary, dirname(TRAEFIK_STATIC_GENERATION_FILE)));
    }
    // The dynamic files this commit publishes from the release, and the
    // routes, kept so that making the generation current again republishes
    // the same bytes. An operator's overrides are edited by hand outside any
    // commit, so a generation never keeps them: restoring one could bring
    // back a password the operator has since changed.
    const routes = renderStackRoutes(resolved.enabled, context);
    const operatorDynamic = traefikDynamicOverrideNames(overrides);
    const dynamicDirectory = join(temporary, TRAEFIK_DYNAMIC_GENERATION_DIRECTORY);
    if (!existsSync(dirname(dynamicDirectory)))
      mkdirSync(dirname(dynamicDirectory), { mode: 0o700 });
    mkdirSync(dynamicDirectory, { mode: 0o700 });
    for (const [name, bytes] of [
      ...serviceFiles.traefik.dynamic,
      [TRAEFIK_ROUTES_FILE, Buffer.from(routes)] as const,
    ]) {
      if (!TRAEFIK_DYNAMIC_FILE_NAME.test(name))
        throw new ServiceFileError(`Unsupported Traefik dynamic file name ${name}`);
      if (operatorDynamic.has(name)) continue;
      await writeDurable(join(dynamicDirectory, name), bytes, 0o400);
    }
    await syncDirectory(dynamicDirectory);
    await syncDirectory(dirname(dynamicDirectory));
    const populatedSecrets = [...secrets].filter(([, values]) => Object.keys(values).length > 0);
    if (populatedSecrets.length > 0) {
      const secretsRoot = join(temporary, GENERATED_SECRETS_DIRNAME);
      mkdirSync(secretsRoot, { mode: 0o700 });
      for (const [serviceId, values] of populatedSecrets) {
        const serviceDirectory = join(secretsRoot, serviceId);
        mkdirSync(serviceDirectory, { mode: 0o700 });
        for (const [key, value] of Object.entries(values)) {
          // Compose bind-mounts a file secret with its host owner and mode (it
          // ignores `uid`/`mode` for file sources), so a container running as
          // another uid (an extension container may run as e.g. 1001) could not read an 0400
          // file. The 0700 directories above are the host-side boundary; the
          // file itself is readable by whichever container mounts it.
          await writeDurable(join(serviceDirectory, key), value, 0o444);
        }
        await syncDirectory(serviceDirectory);
      }
      await syncDirectory(secretsRoot);
    }
    await syncDirectory(temporary);
    const revisionId = options.revisionId ?? `cfg1_${randomBytes(32).toString("base64url")}`;
    const finalGeneration = join(generations, revisionId);
    await options.beforeCommit?.();
    options.signal?.throwIfAborted();
    if (existsSync(finalGeneration)) {
      if (generationDigest(finalGeneration) !== generationDigest(temporary)) {
        throw new Error(`Generation ${revisionId} exists with other content`);
      }
      rmSync(temporary, { recursive: true });
      temporary = undefined;
    } else {
      renameSync(temporary, finalGeneration);
      temporary = undefined;
      await syncDirectory(generations);
      await options.afterGenerationRename?.();
    }
    options.signal?.throwIfAborted();
    if (ensureConfigurationGenerationBase(infraDir, revisionId))
      await syncDirectory(dirname(configurationGenerationBasePath(infraDir, revisionId)));
    const currentRevisionId = currentConfigurationGeneration(infraDir);
    if (
      options.expectedCurrentRevisionId !== undefined &&
      options.expectedCurrentRevisionId !== currentRevisionId
    ) {
      throw new ConfigurationGenerationError({
        outcome: "not_committed",
        reason: "conflict",
        currentRevisionId,
        cleanupFailed: false,
      });
    }
    if (currentRevisionId !== revisionId) {
      const pointer = join(infraDir, CURRENT_CONFIGURATION);
      const pointerTemporary = join(dirname(pointer), `.${basename(pointer)}.${nonce}.tmp`);
      invalidateAppliedSelection(infraDir);
      await invalidateDataPlan(infraDir);
      symlinkSync(pointerTarget(revisionId), pointerTemporary);
      renameSync(pointerTemporary, pointer);
      // The rename is the commit point. Record evidence BEFORE any fallible sync/follow-up.
      committed = {
        revisionId,
        enabledServiceIds: resolved.enabledIdsOrdered,
        warnings: [...(rendered.warnings ?? []), ...secretWarnings],
        stackFileProblems: [],
        serviceFileReport: [],
      };
      await syncDirectory(dirname(join(infraDir, CURRENT_CONFIGURATION)));
    } else {
      committed = {
        revisionId,
        enabledServiceIds: resolved.enabledIdsOrdered,
        warnings: [...(rendered.warnings ?? []), ...secretWarnings],
        stackFileProblems: [],
        serviceFileReport: [],
      };
    }
    await publishDataPlan(infraDir, revisionId);
    publishAppliedSelection(
      infraDir,
      { revisionId, ...readAppliedComposeSelection(infraDir, revisionId) },
      options.env,
    );
    committed.serviceFileReport.push(
      ...describeServiceFiles({
        release,
        overrides,
        // This generation's overrides become the reviewed ones.
        stale: staleOverrides(infraDir, overrides, { record: true }),
      }),
    );
    committed.stackFileProblems.push(
      ...writeStackFiles(
        infraDir,
        resolved.enabled,
        routes,
        serviceFiles,
        rendered.writableBindDirs ?? [],
      ),
    );
    try {
      collectServiceFileTrees(
        infraDir,
        recordedServiceFileTrees(infraDir),
        options.containerBindMounts?.flatMap((mount) => mount.sources),
      );
    } catch (error) {
      // They take little space; the next render tries again.
      committed.stackFileProblems.push(
        `Service-file trees no generation uses were not removed: ${(error as Error).message}`,
      );
    }
    await options.afterCommit?.();
  } catch (error) {
    failure =
      error instanceof Error
        ? error
        : new Error("Configuration generation failed", { cause: error });
  }
  try {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  } catch (error) {
    cleanupFailed = true;
    failure ??=
      error instanceof Error
        ? error
        : new Error("Configuration generation failed", { cause: error });
  }
  if (failure) {
    const result: ConfigurationApplyResult = committed
      ? {
          outcome: "committed",
          revisionId: committed.revisionId,
          enabledServiceIds: committed.enabledServiceIds,
          followUp: "failed",
          cleanupFailed,
        }
      : failure instanceof ConfigurationGenerationError
        ? { ...failure.result, cleanupFailed: failure.result.cleanupFailed || cleanupFailed }
        : { outcome: "not_committed", reason: "failed", cleanupFailed };
    throw new ConfigurationGenerationError(result, failure);
  }
  if (!committed) throw new Error("Configuration generation did not produce commit evidence");
  return committed;
}
