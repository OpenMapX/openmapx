import type { DatabaseFingerprint } from "./database-fingerprint";
import { RELEASE_IMAGE_NAMES, type ReleaseManifest, releaseUpgradeFloor } from "./release-manifest";
import {
  RELEASE_REFUSAL_CODES,
  RELEASE_RELATIONS,
  type ReleaseRefusal,
  type ReleaseRefusalCode,
  type ReleaseRelation,
} from "./release-selection";

export {
  RELEASE_REFUSAL_CODES,
  RELEASE_RELATIONS,
  type ReleaseRefusal,
  type ReleaseRefusalCode,
  type ReleaseRelation,
};

/** Raised by the agent when a candidate release cannot be applied to the instance. */
export class ReleaseRefusedError extends Error {
  readonly errorClass = "release_refused" as const;
  readonly refusal: ReleaseRefusal;
  constructor(refusal: ReleaseRefusal) {
    super(refusal.message);
    this.name = "ReleaseRefusedError";
    this.refusal = refusal;
  }
}

export interface OrderedRelease {
  readonly manifest: ReleaseManifest;
  /** Canonical manifest SHA-256 hex digest. */
  readonly manifestDigest: string;
}

function imageDigest(reference: string): string {
  const index = reference.lastIndexOf("@");
  return index === -1 ? reference : reference.slice(index + 1);
}

function sameReleaseContent(current: ReleaseManifest, candidate: ReleaseManifest): boolean {
  if (current.stateEpoch !== candidate.stateEpoch) return false;
  if (
    current.databaseMigrationHead.tag !== candidate.databaseMigrationHead.tag ||
    current.databaseMigrationHead.when !== candidate.databaseMigrationHead.when
  ) {
    return false;
  }
  for (const name of RELEASE_IMAGE_NAMES) {
    if (imageDigest(current.images[name]) !== imageDigest(candidate.images[name])) {
      return false;
    }
  }
  return true;
}

function floorReleaseText(manifest: ReleaseManifest): string {
  const floor = releaseUpgradeFloor(manifest);
  return floor?.release ? floor.release.slice(1) : "a later release";
}

/** Human-readable release name: `product.version`, else `build <first 12 of sourceRevision>`. */
export function releaseLabel(manifest: ReleaseManifest): string {
  if (manifest.product?.version) return manifest.product.version;
  const revision = manifest.producer.sourceRevision;
  if (typeof revision === "string" && revision.length > 0) {
    return `build ${revision.slice(0, 12)}`;
  }
  return manifest.release;
}

/**
 * The `helper_interface` refusal: the candidate's helper speaks no interface
 * version the running release's agent can launch.
 */
export function helperInterfaceRefusal(
  current: ReleaseManifest,
  candidate: ReleaseManifest,
): ReleaseRefusal {
  return {
    code: "helper_interface",
    message: `${releaseLabel(candidate)} cannot be applied by ${releaseLabel(current)}'s updater. Update to ${floorReleaseText(candidate)} first.`,
  };
}

/**
 * Classifies a candidate release relative to the running release:
 * same digest → `same`; identical five image digests, migration head and state
 * epoch → `promoted`; higher `sourceSequence` → `newer`; lower → `older`;
 * equal `sourceSequence` → `rebuild` when `createdAt` is later, else `older`.
 */
export function releaseRelation(
  current: OrderedRelease,
  candidate: OrderedRelease,
): ReleaseRelation {
  if (current.manifestDigest === candidate.manifestDigest) return "same";
  if (sameReleaseContent(current.manifest, candidate.manifest)) return "promoted";
  if (candidate.manifest.sourceSequence > current.manifest.sourceSequence) return "newer";
  if (candidate.manifest.sourceSequence < current.manifest.sourceSequence) return "older";
  return Date.parse(candidate.manifest.createdAt) > Date.parse(current.manifest.createdAt)
    ? "rebuild"
    : "older";
}

/**
 * Evaluates apply guards in precedence order: `older`, `below_floor`,
 * `schema_older` (when `fingerprint` is supplied), and `helper_interface`
 * (when `helperInterface` is supplied). `state_epoch` is raised during
 * manifest parsing via `ReleaseStateEpochError`.
 *
 * Returns `null` immediately when the relation is `same`. For `schema_older`,
 * the message names the running manifest's migration head tag when it matches
 * the database's recorded migration time; without a known tag, it shows the
 * recorded migration time.
 */
export function releaseRefusal(input: {
  current: OrderedRelease;
  candidate: OrderedRelease;
  fingerprint: DatabaseFingerprint | null;
  helperInterface?: { candidate: readonly number[]; launcher: readonly number[] };
}): ReleaseRefusal | null {
  const { current, candidate, fingerprint, helperInterface } = input;
  const relation = releaseRelation(current, candidate);
  if (relation === "same") return null;

  const candidateLabel = releaseLabel(candidate.manifest);
  const currentLabel = releaseLabel(current.manifest);

  if (relation === "older") {
    return {
      code: "older",
      message: `${candidateLabel} is older than the running ${currentLabel}. To return to an older release, restore a backup taken on it.`,
    };
  }

  const floor = releaseUpgradeFloor(candidate.manifest);
  if (
    floor !== null &&
    ((relation !== "promoted" && floor.sourceSequence === null) ||
      (floor.sourceSequence !== null && current.manifest.sourceSequence < floor.sourceSequence))
  ) {
    return {
      code: "below_floor",
      message: `${candidateLabel} cannot be applied to ${currentLabel}. Update to ${floorReleaseText(candidate.manifest)} first.`,
    };
  }

  if (
    fingerprint !== null &&
    fingerprint.newestMigrationAt !== null &&
    fingerprint.newestMigrationAt > candidate.manifest.databaseMigrationHead.when
  ) {
    const schemaTag =
      current.manifest.databaseMigrationHead.when === fingerprint.newestMigrationAt
        ? current.manifest.databaseMigrationHead.tag
        : String(fingerprint.newestMigrationAt);
    return {
      code: "schema_older",
      message: `${candidateLabel} does not know this database's schema (${schemaTag}).`,
    };
  }

  if (helperInterface) {
    const launcherVersions = new Set(helperInterface.launcher);
    const compatible = helperInterface.candidate.some((version) => launcherVersions.has(version));
    if (!compatible) return helperInterfaceRefusal(current.manifest, candidate.manifest);
  }

  return null;
}
