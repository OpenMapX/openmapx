import {
  extensionManifestSchema,
  validateExtensionManifest,
} from "@openmapx/extension-contracts/extension";
import type { GrantId } from "@openmapx/extension-contracts/grants";
import {
  type ComponentRequirement,
  extensionManifestRequirement,
  HOST_PLATFORM_VERSIONS,
  incompatibleRequirements,
} from "@openmapx/extension-contracts/platform";
import {
  communityServiceManifestSchema,
  deriveGrants,
  type ServiceManifest,
  serviceImagePinProblem,
  validateServiceManifest,
} from "@openmapx/extension-contracts/service";

interface AuthoringResult {
  valid: boolean;
  errors: string[];
}

function protocolResult(
  requirement: ComponentRequirement,
  result: AuthoringResult,
): AuthoringResult {
  const [problem] = incompatibleRequirements([requirement]);
  if (!problem) return result;
  return {
    valid: false,
    errors: [
      `Extension ${problem.reason === "webPlatform" ? "web " : ""}protocol ${problem.required} is not compatible with ${HOST_PLATFORM_VERSIONS[problem.reason]}`,
    ],
  };
}

/** Compose portable manifest validity with this tool's supported extension protocol. */
export function validateExtensionAuthoringInput(raw: unknown): AuthoringResult {
  const result = validateExtensionManifest(raw);
  if (!result.valid) return result;
  const manifest = extensionManifestSchema.parse(raw);
  return protocolResult(extensionManifestRequirement(manifest.id, manifest), result);
}

/**
 * A community service manifest, checked against this tool's supported extension
 * protocol and the host's rule for its image, with the grants an administrator
 * approves when installing it.
 */
export function validateServiceAuthoringInput(
  raw: unknown,
): AuthoringResult & { grants: GrantId[] } {
  const result = validateServiceManifest(raw, { firstParty: false });
  if (!result.valid) return { ...result, grants: [] };
  const manifest = communityServiceManifestSchema.parse(raw);
  const checked = protocolResult(
    { kind: "service", id: manifest.id, platform: manifest.platform },
    result,
  );
  const unpinned = serviceImagePinProblem(manifest);
  const errors = unpinned ? [...checked.errors, unpinned] : checked.errors;
  const valid = errors.length === 0;
  return { valid, errors, grants: valid ? deriveGrants(manifest as ServiceManifest) : [] };
}
