import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExpoConfig } from "expo/config";
import type { ConfigPlugin } from "expo/config-plugins";
import {
  IOSConfig,
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withEntitlementsPlist,
  withInfoPlist,
  withXcodeProject,
} from "expo/config-plugins";
// Explicit `.ts` specifiers: Expo transpiles only the plugin entry file, so
// Node resolves these imports and needs the real extension.
import type { MobileBuildConfig } from "../config/mobileConfig.ts";
import { readMobileConfig } from "../config/mobileConfig.ts";
import { buildResources } from "../release/build-resources.ts";
import { applyCarConfig } from "./carConfigTransforms.ts";
import {
  type AndroidManifestLike,
  applyAndroidApplicationSecurity,
  applyAndroidPermissions,
  applyAndroidReleaseSigning,
  applyAppTransportSecurity,
  applyAssociatedDomains,
  applyBackgroundModes,
  applyDataProtection,
  applyLocationServiceType,
  applyUrlSchemes,
  buildDataExtractionRulesXml,
  buildNetworkSecurityConfigXml,
  FORBIDDEN_IOS_ENTITLEMENTS,
  FORBIDDEN_IOS_SHARING_KEYS,
  type InfoPlistLike,
  type NativeConfigInput,
  removeAppBoundDomains,
  removeUnusedUsageDescriptions,
  stripIosOnlyStringResources,
  UNUSED_IOS_USAGE_DESCRIPTION_KEYS,
} from "./nativeConfigTransforms.ts";

/**
 * Derives the plugin's inputs from the same validated build configuration the
 * rest of the app uses, so the generated native policy can never disagree with
 * the compiled origins.
 */
export function nativeConfigInputFrom(mobile: Readonly<MobileBuildConfig>): NativeConfigInput {
  const web = new URL(mobile.webOrigin);
  const api = new URL(mobile.apiOrigin);
  return {
    release: mobile.release,
    webHost: web.hostname,
    apiHost: api.hostname,
    usesCleartextOrigin: web.protocol === "http:" || api.protocol === "http:",
    hasAppleTeamId: Boolean(mobile.appleTeamId),
    scheme: mobile.scheme,
  };
}

/**
 * Applies the OpenMapX-specific native settings that Expo's own plugins do not
 * express: the exact background-mode set, associated
 * domains, transport policy, and the Android location foreground-service type.
 *
 * Every mod is a pure transform over the document it receives, so a second
 * prebuild — or a second application of this plugin — produces identical output.
 */
export const withOpenMapXNativeConfig: ConfigPlugin = (config) => {
  const input = nativeConfigInputFrom(readMobileConfig(process.env));

  let next: ExpoConfig = withInfoPlist(config, (plistConfig) => {
    const plist = plistConfig.modResults as InfoPlistLike;
    const updated = applyDataProtection(
      applyUrlSchemes(
        applyAppTransportSecurity(
          removeUnusedUsageDescriptions(applyBackgroundModes(removeAppBoundDomains(plist))),
          input,
        ),
        input.scheme,
      ),
    );
    for (const key of [
      "WKAppBoundDomains",
      ...UNUSED_IOS_USAGE_DESCRIPTION_KEYS,
      ...FORBIDDEN_IOS_SHARING_KEYS,
    ]) {
      delete plistConfig.modResults[key];
    }
    Object.assign(plistConfig.modResults, updated);
    return plistConfig;
  });

  next = withXcodeProject(next, (mod) => {
    const root = mod.modRequest.projectRoot;
    const projectName = IOSConfig.XcodeUtils.getProjectName(root);
    const groupName = `${projectName}/Supporting`;
    const group = IOSConfig.XcodeUtils.ensureGroupRecursively(mod.modResults, groupName);
    const target = join(root, "ios", groupName);
    mkdirSync(target, { recursive: true });
    for (const [name, contents] of Object.entries(buildResources(root))) {
      writeFileSync(join(target, name), contents, "utf8");
      if (!group?.children.some((entry: { comment?: string }) => entry.comment === name)) {
        IOSConfig.XcodeUtils.addResourceFileToGroup({
          filepath: name,
          groupName,
          project: mod.modResults,
          isBuildFile: true,
        });
      }
    }
    return mod;
  });

  next = withEntitlementsPlist(next, (entitlementsConfig) => {
    const updated = applyAssociatedDomains(entitlementsConfig.modResults, input);
    // Assigning rather than replacing keeps Expo's own reference intact, so the
    // keys the transform dropped need explicit deletion.
    for (const key of FORBIDDEN_IOS_ENTITLEMENTS) delete entitlementsConfig.modResults[key];
    if (!("com.apple.developer.associated-domains" in updated)) {
      delete entitlementsConfig.modResults["com.apple.developer.associated-domains"];
    }
    Object.assign(entitlementsConfig.modResults, updated);
    return entitlementsConfig;
  });

  next = withAndroidManifest(next, (manifestConfig) => {
    const manifest = manifestConfig.modResults as unknown as AndroidManifestLike;
    const updated = applyAndroidApplicationSecurity(
      applyCarConfig(applyLocationServiceType(applyAndroidPermissions(manifest))),
      input,
    );
    // Service intent visibility is sufficient for the on-device recognizer;
    // the speech plugin's default Google-app package query is unnecessary.
    for (const query of manifestConfig.modResults.manifest.queries ?? []) {
      if (
        query.intent?.some((intent) =>
          intent.action?.some(
            (action) => action.$["android:name"] === "android.speech.RecognitionService",
          ),
        )
      ) {
        delete query.package;
      }
    }
    manifestConfig.modResults = updated as unknown as typeof manifestConfig.modResults;
    return manifestConfig;
  });

  // Release builds only: a development build's release variant keeps Expo's
  // debug signing, so a contributor can still install it locally.
  if (input.release || process.env.OPENMAPX_UNSIGNED_REHEARSAL === "1") {
    next = withAppBuildGradle(next, (gradleConfig) => {
      if (gradleConfig.modResults.language !== "groovy") {
        throw new Error("release signing expects the generated app/build.gradle to be Groovy");
      }
      gradleConfig.modResults.contents = applyAndroidReleaseSigning(
        gradleConfig.modResults.contents,
      );
      return gradleConfig;
    });
  }

  next = withDangerousMod(next, [
    "android",
    (danger) => {
      const assets = join(danger.modRequest.platformProjectRoot, "app/src/main/assets");
      mkdirSync(assets, { recursive: true });
      for (const [name, contents] of Object.entries(
        buildResources(danger.modRequest.projectRoot),
      )) {
        writeFileSync(join(assets, name), contents, "utf8");
      }
      // Android's XML network policy takes precedence over Expo's debug
      // manifest cleartext flag. Keep Metro exceptions in debug resources so
      // they cannot reach a release APK/AAB, even after a release prebuild.
      for (const variant of ["main", "debug"] as const) {
        const target = join(
          danger.modRequest.platformProjectRoot,
          `app/src/${variant}/res/xml/network_security_config.xml`,
        );
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, buildNetworkSecurityConfigXml(input, variant), "utf8");
      }

      const resourcesRoot = join(danger.modRequest.platformProjectRoot, "app/src/main/res");
      writeFileSync(
        join(resourcesRoot, "xml/data_extraction_rules.xml"),
        buildDataExtractionRulesXml(),
        "utf8",
      );

      // Expo's `locales` field is platform-agnostic and writes the iOS usage
      // descriptions into Android string resources too, which fails
      // `lintVitalRelease` with `ExtraTranslation`. Remove them here, after that
      // writer has run.
      if (existsSync(resourcesRoot)) {
        for (const entry of readdirSync(resourcesRoot)) {
          if (!entry.startsWith("values-")) continue;
          const strings = join(resourcesRoot, entry, "strings.xml");
          if (!existsSync(strings)) continue;
          const stripped = stripIosOnlyStringResources(readFileSync(strings, "utf8"));
          if (stripped !== null) {
            writeFileSync(strings, stripped, "utf8");
            continue;
          }
          rmSync(strings, { force: true });
          // An empty locale resource directory serves no purpose either.
          const localeDirectory = join(resourcesRoot, entry);
          if (readdirSync(localeDirectory).length === 0) {
            rmSync(localeDirectory, { recursive: true, force: true });
          }
        }
      }
      return danger;
    },
  ]);

  return next;
};

export default withOpenMapXNativeConfig;
