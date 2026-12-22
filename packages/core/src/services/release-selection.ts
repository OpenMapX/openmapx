/** Pure release selection shared by runtime validation and browser-safe schemas. */
export const RELEASE_SELECTOR_ENV = "OPENMAPX_RELEASE";
export const RELEASE_REPOSITORY_ENV = "OPENMAPX_RELEASE_MANIFEST_REPOSITORY";
export const DEFAULT_RELEASE_MANIFEST_REPOSITORY = "ghcr.io/openmapx/release-manifest";
/** A product version: a stable calendar version, or a numbered alpha, beta or release candidate. */
export const PRODUCT_VERSION_PATTERN =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.(0|[1-9]\d*))?$/;
export const RELEASE_RELATIONS = ["same", "promoted", "rebuild", "newer", "older"] as const;
export type ReleaseRelation = (typeof RELEASE_RELATIONS)[number];
export const RELEASE_REFUSAL_CODES = [
  "older",
  "schema_older",
  "below_floor",
  "state_epoch",
  "helper_interface",
  "unsupported_origin",
] as const;
export type ReleaseRefusalCode = (typeof RELEASE_REFUSAL_CODES)[number];
export interface ReleaseRefusal {
  readonly code: ReleaseRefusalCode;
  readonly message: string;
}
export type ReleaseSelection =
  | { kind: "local" }
  | {
      kind: "stable" | "main" | "preview" | "version" | "digest";
      selector: string;
      manifestImage: string;
      manifestRepository: string;
      imagePrefix: string;
      expectedVersion?: string;
    };
/** What a check on `stable` says while no stable release has been published. */
export const STABLE_RELEASE_UNPUBLISHED_MESSAGE =
  "No stable release has been published yet. Choose `preview` to follow named prereleases or `main` for development builds.";
const MISSING_MANIFEST_PATTERN = /manifest\b.*\b(?:unknown|not found)|manifest unknown/i;

/** Whether a failed `docker pull`'s output says the registry has no such manifest. */
export function isMissingReleaseManifestOutput(output: string): boolean {
  return MISSING_MANIFEST_PATTERN.test(output);
}

/** A check on `stable` before any stable release exists; it never falls back to another channel. */
export class StableReleaseUnpublishedError extends Error {
  readonly errorClass = "release_unpublished" as const;
  constructor(options?: ErrorOptions) {
    super(STABLE_RELEASE_UNPUBLISHED_MESSAGE, options);
    this.name = "StableReleaseUnpublishedError";
  }
}

export function imagePrefixOf(image: string): string {
  return image.slice(0, image.lastIndexOf("/"));
}
export function normalizeReleaseSelection(
  selector: string = "stable",
  manifestRepository: string = DEFAULT_RELEASE_MANIFEST_REPOSITORY,
): ReleaseSelection {
  if (
    !/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?\/[a-z0-9][a-z0-9._/-]*\/release-manifest$/.test(
      manifestRepository,
    ) ||
    manifestRepository.split("/").some((part) => part === "." || part === ".." || part === "")
  )
    throw new Error(
      `${RELEASE_REPOSITORY_ENV} must be a registry/namespace/release-manifest repository without a tag or digest`,
    );
  if (selector === "local") return { kind: "local" };
  const kind =
    selector === "stable" || selector === "main" || selector === "preview"
      ? selector
      : PRODUCT_VERSION_PATTERN.test(selector)
        ? "version"
        : /^sha256:[a-f0-9]{64}$/.test(selector)
          ? "digest"
          : undefined;
  if (!kind)
    throw new Error(
      `Unsupported ${RELEASE_SELECTOR_ENV}: ${selector}. Choose stable, preview, main, an exact version or digest, or local.`,
    );
  return {
    kind,
    selector,
    manifestRepository,
    manifestImage: `${manifestRepository}${kind === "digest" ? "@" : ":"}${kind === "version" ? selector.slice(1) : selector}`,
    imagePrefix: imagePrefixOf(manifestRepository),
    ...(kind === "version" ? { expectedVersion: selector } : {}),
  };
}
