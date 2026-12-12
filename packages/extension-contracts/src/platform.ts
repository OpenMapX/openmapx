import z from "zod/v4";
/** Extension protocol version, independent of product and package versions. */
export const PLATFORM_VERSION = "1.0";
/**
 * Web extension protocol version: the browser-side module contract, versioned
 * apart from the backend protocol so either can change without the other.
 */
export const WEB_PLATFORM_VERSION = "1.0";
const PLATFORM_VERSION_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
export const platformVersionSchema = z
  .string()
  .regex(PLATFORM_VERSION_PATTERN, "must use major.minor protocol version syntax")
  .refine(
    (value) => value.split(".").map(Number).every(Number.isSafeInteger),
    "protocol components must be safe integers",
  );
export function satisfiesPlatformVersion(required: string, current = PLATFORM_VERSION): boolean {
  if (!PLATFORM_VERSION_PATTERN.test(required) || !PLATFORM_VERSION_PATTERN.test(current))
    return false;
  const [requiredMajor, requiredMinor] = required.split(".").map(Number);
  const [currentMajor, currentMinor] = current.split(".").map(Number);
  if (
    requiredMinor === undefined ||
    currentMinor === undefined ||
    ![requiredMajor, requiredMinor, currentMajor, currentMinor].every(Number.isSafeInteger)
  )
    return false;
  return requiredMajor === currentMajor && currentMinor >= requiredMinor;
}
export function satisfiesWebPlatformVersion(
  required: string,
  current: string = WEB_PLATFORM_VERSION,
): boolean {
  return satisfiesPlatformVersion(required, current);
}

/** The two protocol versions a host provides. */
export interface HostPlatformVersions {
  platform: string;
  webPlatform: string;
}
export const HOST_PLATFORM_VERSIONS: HostPlatformVersions = Object.freeze({
  platform: PLATFORM_VERSION,
  webPlatform: WEB_PLATFORM_VERSION,
});
export interface ComponentRequirement {
  kind: "extension" | "service" | "integration";
  id: string;
  /** Declared `platform`; "" when the manifest states none. */
  platform: string;
  /** Declared `webPlatform`. Present only for a component that ships web code; "" when it ships web code and states none. */
  webPlatform?: string;
}
export interface Incompatibility extends ComponentRequirement {
  reason: "platform" | "webPlatform";
  required: string;
}

/**
 * The requirements `host` does not meet, in input order, the backend protocol
 * before the web protocol of the same component. A requirement that is not
 * `major.minor` is never met. The web protocol is compared only for a
 * component that ships web code, so a backend-only component is untouched
 * when only the web protocol moves.
 */
export function incompatibleRequirements(
  requirements: readonly ComponentRequirement[],
  host: HostPlatformVersions = HOST_PLATFORM_VERSIONS,
): Incompatibility[] {
  const found: Incompatibility[] = [];
  for (const requirement of requirements) {
    if (!satisfiesPlatformVersion(requirement.platform, host.platform))
      found.push({ ...requirement, reason: "platform", required: requirement.platform });
    if (
      requirement.webPlatform !== undefined &&
      !satisfiesWebPlatformVersion(requirement.webPlatform, host.webPlatform)
    )
      found.push({ ...requirement, reason: "webPlatform", required: requirement.webPlatform });
  }
  return found;
}

/**
 * Why this release cannot run an installed integration, or null when it can.
 * Passed as it is to the integration loader's compatibility resolver. The web
 * protocol is compared only for an integration that ships web code; one that
 * states no protocol needs one this release cannot satisfy.
 */
export function integrationIncompatibility(manifest: IntegrationProtocols): Incompatibility | null {
  return incompatibleRequirements([integrationRequirement(manifest)])[0] ?? null;
}

export interface IntegrationProtocols {
  id: string;
  platform?: string;
  webPlatform?: string;
  frontend?: { entry?: string };
}

export function integrationRequirement(manifest: IntegrationProtocols): ComponentRequirement {
  return {
    kind: "integration",
    id: manifest.id,
    platform: manifest.platform ?? "",
    ...(manifest.frontend?.entry ? { webPlatform: manifest.webPlatform ?? "" } : {}),
  };
}

/**
 * What an extension's own `extension.json` requires: its `platform`, and its
 * `webPlatform` only when it declares one. A manifest that states no platform
 * requires one no release provides.
 */
export function extensionManifestRequirement(id: string, manifest: unknown): ComponentRequirement {
  const declared =
    manifest && typeof manifest === "object" ? (manifest as Record<string, unknown>) : {};
  return {
    kind: "extension",
    id,
    platform: typeof declared.platform === "string" ? declared.platform : "",
    ...(typeof declared.webPlatform === "string" ? { webPlatform: declared.webPlatform } : {}),
  };
}
