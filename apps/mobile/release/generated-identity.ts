import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MOBILE_PROTOCOL_MAX, MOBILE_PROTOCOL_MIN } from "@openmapx/core/navigation";
import type { GeneratedNativeSurface } from "../scripts/generatedNativeChecks.ts";
import { iosAppDirectory } from "../scripts/readGeneratedNative.ts";
import { buildResources, NOTICES_FILE } from "./build-resources.ts";
import { identity, readVersion } from "./context.ts";
import { sha256 } from "./release-manifest.ts";
import { validateReleaseVersion } from "./schema.ts";

export function checkGeneratedIdentity(mobileRoot: string, generated: GeneratedNativeSurface) {
  const version = readVersion();
  const { appId } = identity();
  const gradle = readFileSync(join(mobileRoot, "android/app/build.gradle"), "utf8");
  if (
    validateReleaseVersion(version).length ||
    version.protocol.min !== MOBILE_PROTOCOL_MIN ||
    version.protocol.max !== MOBILE_PROTOCOL_MAX
  )
    throw new Error("Invalid mobile version descriptor or runtime protocol mismatch");
  if (
    gradle.match(/^\s*applicationId\s+['"]([^'"]+)['"]/m)?.[1] !== appId ||
    gradle.match(/^\s*versionName\s+['"]([^'"]+)['"]/m)?.[1] !== version.androidVersionName ||
    gradle.match(/^\s*versionCode\s+(\d+)/m)?.[1] !== String(version.androidVersionCode)
  )
    throw new Error("Generated Android identifier, version or counter mismatch");
  if (
    generated.infoPlist.CFBundleShortVersionString !== version.marketingVersion ||
    generated.infoPlist.CFBundleVersion !== version.iosBuildNumber
  )
    throw new Error("Generated iOS version or counter mismatch");
  const resources = buildResources(mobileRoot);
  for (const [name, contents] of Object.entries(resources)) {
    if (!generated.pbxproj.includes(`${name} in Resources`))
      throw new Error("Missing iOS build resource");
    for (const base of [
      join(mobileRoot, "android/app/src/main/assets"),
      join(iosAppDirectory(mobileRoot), "Supporting"),
    ]) {
      if (readFileSync(join(base, name), "utf8") !== contents)
        throw new Error(`Stale build resource ${name}. Regenerate the native projects.`);
    }
  }
  return sha256(resources[NOTICES_FILE]);
}
