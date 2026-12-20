import type { ConfigurationApplyResult, EngineHold } from "../ops/contract";
import type { TrustedConfigurationPayload } from "../ops/trusted-config";
import type { ContainerBindMounts } from "./container-mounts";
import type { ReleaseManifest } from "./release-manifest";
import type { ReleaseServiceFiles } from "./release-service-files";
import type { ServiceFileReportLine } from "./service-file-report";
import type { LoadedService } from "./types";

export const MAX_GENERATION_BYTES = 2 * 1024 * 1024;
export const RESOLVED_CONFIG_FILE = "resolved-config.generated.json";
/** The format version of a generation's resolved configuration. */
export const RESOLVED_CONFIG_VERSION = 1;
/** The release whose images the generation pins, as its canonical manifest. */
export const RELEASE_MANIFEST_FILE = "release-manifest.json";
/** The registry OCI digest (`sha256:…`) of the release the generation pins, when it was known at commit. */
export const RELEASE_OCI_DIGEST_FILE = "release-oci-digest";
export const OCI_DIGEST = /^sha256:[a-f0-9]{64}$/;
export const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
export const GENERATION_IMAGES_FILE = "images.json";
/** The pinned CLI image for the generation, or `local`. */
export const GENERATION_CLI_IMAGE_FILE = "cli-image";
/** Deployment environment fingerprint and effective backup age at commit time. */
export const GENERATION_ENV_RECORD_FILE = "env.json";
/** The services the PostgreSQL major guard held at an earlier image when the generation was committed. */
export const GENERATION_ENGINE_HOLDS_FILE = "engine-holds.json";
export const REVISION = /^cfg1_[A-Za-z0-9_-]{43}$/;
export const UNSAFE =
  "Configuration generation is not owned by this user or has unsafe permissions";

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

/**
 * One configuration generation: everything a render needs that is not in the
 * manifests. `selectedRoots` is the selection being applied; config and
 * secrets may name any registered service, so a generation carries what was
 * saved for services that are not enabled yet.
 */
export type ConfigurationInput = Omit<TrustedConfigurationPayload, "selectedRoots"> & {
  selectedRoots: string[];
};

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

export interface GenerationRelease {
  manifest: ReleaseManifest;
  manifestDigest: string;
  /**
   * Registry OCI digest without `sha256:` prefix, as the generation recorded it
   * at commit, else from the release cache; null when neither has it.
   */
  ociDigest: string | null;
}
