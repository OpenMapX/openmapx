import type { DatabaseFingerprint } from "./database-fingerprint";
import { firstUpgradeHop, releaseHistorySchema } from "./release-history";
import {
  PRODUCT_VERSION_PATTERN,
  RELEASE_IMAGE_NAMES,
  type ReleaseManifest,
  releaseManifestDigest,
  releaseUpgradeFloor,
} from "./release-manifest";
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

function originRefusal(current: OrderedRelease, candidate: OrderedRelease): ReleaseRefusal | null {
  const from = current.manifest;
  const to = candidate.manifest;
  if (
    !from.product &&
    !to.product &&
    !PRODUCT_VERSION_PATTERN.test(from.release) &&
    !PRODUCT_VERSION_PATTERN.test(to.release)
  )
    return null;
  const parsed = releaseHistorySchema.safeParse(to.product);
  const installed = from.product?.version;
  const history = parsed.success ? parsed.data : undefined;
  const source = history?.upgradeHistory.find((row) => row.version === installed);
  const recognized =
    installed &&
    from.release === `v${installed}` &&
    history &&
    to.release === `v${history.version}` &&
    source?.manifestSha256 === current.manifestDigest &&
    releaseManifestDigest(from) === current.manifestDigest;
  if (recognized && history.upgradeOrigins.includes(installed)) return null;
  if (
    recognized &&
    history.promotedFrom?.version === installed &&
    history.promotedFrom.manifestSha256 === current.manifestDigest
  ) {
    // Normalize only fields the promotion workflow may change. Check all
    // image references, provenance, migration bytes, floor and direct edges.
    const expected = {
      ...from,
      release: to.release,
      createdAt: to.createdAt,
      product: {
        ...from.product,
        version: history.version,
        upgradeHistory: history.upgradeHistory,
        promotedFrom: history.promotedFrom,
      },
    };
    if (releaseManifestDigest(expected) === releaseManifestDigest(to)) return null;
  }
  const next = recognized ? firstUpgradeHop(history, installed) : undefined;
  return {
    code: "unsupported_origin",
    message:
      `${releaseLabel(candidate.manifest)} has no verified direct upgrade from ${releaseLabel(from)}. ` +
      (next
        ? `Set OPENMAPX_RELEASE=v${next}, run openmapx update check, verify the release ID and digest, then apply that checked release first.`
        : "Keep the current installation intact. Verify the installed release and backup, or install fresh in a separate directory."),
  };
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

  return originRefusal(current, candidate);
}
