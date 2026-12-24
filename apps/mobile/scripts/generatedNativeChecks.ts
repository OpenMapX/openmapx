import { INTAKE_RECEIVER } from "../config/nativeIntakeConfig.ts";
/**
 * Policy checks over the *generated* native projects.
 *
 * These are pure functions over already-parsed documents so the rules can be
 * unit-tested against hostile fixtures without running a prebuild. The CLI
 * wrapper (`assert-generated-native.mts`) does the file reading.
 *
 * The contract is deliberately closed: an unexpected permission, entitlement,
 * background mode or cleartext allowance is a failure, not a warning. A clean
 * regeneration that no longer matches the committed configuration means someone
 * hand-edited build output, which is the exact failure mode CNG must prevent.
 */
import type { AndroidManifestLike } from "../plugins/nativeConfigTransforms.ts";
import {
  buildDataExtractionRulesXml,
  DATA_EXTRACTION_RULES_RESOURCE,
  FORBIDDEN_IOS_ENTITLEMENTS,
  FORBIDDEN_IOS_SHARING_KEYS,
  IOS_DATA_PROTECTION_CLASS,
  REQUIRED_ANDROID_PERMISSIONS,
  UNUSED_IOS_USAGE_DESCRIPTION_KEYS,
} from "../plugins/nativeConfigTransforms.ts";

export interface ExpectedNativeSurface {
  release: boolean;
  appId: string;
  scheme: string;
  webHost: string;
  usesCleartextOrigin: boolean;
  hasAppleTeamId: boolean;
  iosDeploymentTarget: string;
  androidMinSdk: number;
  androidCompileSdk: number;
  androidTargetSdk: number;
}

export interface GeneratedNativeSurface {
  infoPlist: Record<string, unknown>;
  navigationExtension?: Record<string, unknown>;
  shareExtension?: {
    infoPlist: Record<string, unknown>;
    entitlements: Record<string, unknown>;
    privacy: Record<string, unknown>;
  };
  entitlements: Record<string, unknown>;
  /** Raw `project.pbxproj` text. */
  pbxproj: string;
  /** Parsed `ios/Podfile.properties.json`. */
  podfileProperties: Record<string, string>;
  androidManifest: AndroidManifestLike;
  networkSecurityConfig: string;
  dataExtractionRules: string;
  /** Raw `android/gradle.properties` text. */
  gradleProperties: string;
  /**
   * `android:foregroundServiceType` of Expo's location service as declared by
   * whichever manifest wins the merge — the app's own, or the library's.
   */
  locationServiceForegroundType: string | undefined;
}

/** Permissions that must never reach a generated manifest without removal. */
export const FORBIDDEN_ANDROID_PERMISSIONS = [
  "android.permission.FOREGROUND_SERVICE_MICROPHONE",
  "android.permission.CAMERA",
  "android.permission.READ_CONTACTS",
  "android.permission.READ_CALENDAR",
  "android.permission.READ_PHONE_STATE",
  "android.permission.READ_SMS",
  "android.permission.BLUETOOTH_SCAN",
  "android.permission.READ_EXTERNAL_STORAGE",
  "android.permission.WRITE_EXTERNAL_STORAGE",
  "android.permission.READ_MEDIA_IMAGES",
  "android.permission.READ_MEDIA_VIDEO",
  "android.permission.READ_MEDIA_AUDIO",
  "android.permission.SCHEDULE_EXACT_ALARM",
  "android.permission.USE_EXACT_ALARM",
  "android.permission.SYSTEM_ALERT_WINDOW",
  "android.permission.QUERY_ALL_PACKAGES",
  "android.permission.BIND_ACCESSIBILITY_SERVICE",
  "com.google.android.gms.permission.AD_ID",
  "com.google.android.c2dm.permission.RECEIVE",
] as const;

function asStringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : null;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function gradleProperty(properties: string, key: string): string | undefined {
  const match = properties.match(new RegExp(`^${key.replace(/\./g, "\\.")}=(.*)$`, "m"));
  return match?.[1]?.trim();
}

function checkIos(
  generated: GeneratedNativeSurface,
  expected: ExpectedNativeSurface,
  fail: (message: string) => void,
): void {
  const { infoPlist, entitlements } = generated;
  if (infoPlist.NSSupportsLiveActivities !== true) fail("NSSupportsLiveActivities must be enabled");
  const scenes = asObject(infoPlist.UIApplicationSceneManifest);
  const applicationScenes = asObject(
    scenes.UISceneConfigurations,
  ).UIWindowSceneSessionRoleApplication;
  if (
    scenes.UIApplicationSupportsMultipleScenes !== false ||
    !Array.isArray(applicationScenes) ||
    applicationScenes.length !== 1 ||
    asObject(applicationScenes[0]).UISceneDelegateClassName !==
      "$(PRODUCT_MODULE_NAME).SceneDelegate"
  ) {
    fail("iOS scene lifecycle must use the Expo single-window scene delegate");
  }
  const extension = generated.navigationExtension;
  const point = extension?.NSExtension as Record<string, unknown> | undefined;
  if (
    point?.NSExtensionPointIdentifier !== "com.apple.widgetkit-extension" ||
    extension?.CFBundleVersion !== "$(CURRENT_PROJECT_VERSION)" ||
    extension?.CFBundleShortVersionString !== "$(MARKETING_VERSION)"
  ) {
    fail("navigation extension must be WidgetKit with host-derived versions");
  }
  if (
    !generated.pbxproj.includes("APPLICATION_EXTENSION_API_ONLY = YES;") ||
    !generated.pbxproj.includes("OpenMapXNavigationSurface.appex in Copy Files")
  ) {
    fail("navigation extension must be extension-safe and embedded in the app");
  }

  const bundleIds = [
    ...new Set(
      [...generated.pbxproj.matchAll(/PRODUCT_BUNDLE_IDENTIFIER = "?([^";\n]+)"?;/g)].map(
        (match) => match[1],
      ),
    ),
  ];
  const expectedIds = [
    expected.appId,
    `${expected.appId}.NavigationSurface`,
    `${expected.appId}.ShareExtension`,
  ];
  if (bundleIds.length !== 3 || expectedIds.some((id) => !bundleIds.includes(id))) {
    fail(
      `expected exactly app, navigation and share extension bundle identifiers: ${expectedIds.join(", ")}`,
    );
  }

  const deploymentTargets = [
    ...new Set(
      [...generated.pbxproj.matchAll(/IPHONEOS_DEPLOYMENT_TARGET = ([^;\n]+);/g)].flatMap(
        ([, target]) => target?.trim() ?? [],
      ),
    ),
  ];
  if (!deploymentTargets.includes(expected.iosDeploymentTarget)) {
    fail(
      `iOS deployment target ${deploymentTargets.join("/") || "(none)"} does not include ${expected.iosDeploymentTarget}`,
    );
  }
  if (generated.podfileProperties["ios.deploymentTarget"] !== expected.iosDeploymentTarget) {
    fail("Podfile deployment target disagrees with the configured minimum iOS version");
  }

  if ("WKAppBoundDomains" in infoPlist)
    fail("WKAppBoundDomains would disable the bridge on added servers");

  const backgroundModes = asStringArray(infoPlist.UIBackgroundModes) ?? [];
  if (backgroundModes.length !== 1 || backgroundModes[0] !== "location") {
    fail(`UIBackgroundModes must be exactly ["location"], found [${backgroundModes.join(", ")}]`);
  }
  if (backgroundModes.includes("audio")) {
    fail("the audio background mode is not declared by this release");
  }

  for (const key of [
    "NSMicrophoneUsageDescription",
    "NSSpeechRecognitionUsageDescription",
    "NSLocationWhenInUseUsageDescription",
    "NSLocationAlwaysAndWhenInUseUsageDescription",
  ]) {
    const value = infoPlist[key];
    if (typeof value !== "string" || value.trim().length < 40) {
      fail(`${key} is missing or too short to be a real purpose string`);
    } else if (value.includes("$(PRODUCT_NAME)") || /allow .* to access/i.test(value)) {
      fail(`${key} still contains the generated placeholder text`);
    }
  }
  for (const key of UNUSED_IOS_USAGE_DESCRIPTION_KEYS) {
    if (key in infoPlist) fail(`${key} declares a protected resource this app never requests`);
  }

  const transport = infoPlist.NSAppTransportSecurity as Record<string, unknown> | undefined;
  if (transport?.NSAllowsArbitraryLoads !== false) {
    fail("NSAppTransportSecurity must set NSAllowsArbitraryLoads to false");
  }
  if (expected.release && transport && "NSExceptionDomains" in transport) {
    fail("a release build must declare no App Transport Security exception domains");
  }

  const urlTypes = (infoPlist.CFBundleURLTypes ?? []) as Array<{ CFBundleURLSchemes?: string[] }>;
  const schemes = urlTypes.flatMap((entry) => entry.CFBundleURLSchemes ?? []);
  if (schemes.length !== 1 || schemes[0] !== expected.scheme) {
    fail(`CFBundleURLSchemes must be exactly [${expected.scheme}], found [${schemes.join(", ")}]`);
  }

  if (infoPlist.NSFileProtectionKey !== IOS_DATA_PROTECTION_CLASS) {
    fail(`the app container must declare ${IOS_DATA_PROTECTION_CLASS}`);
  }
  if (infoPlist.LSSupportsOpeningDocumentsInPlace !== true)
    fail("LSSupportsOpeningDocumentsInPlace must be explicitly true");
  const group = `group.${expected.appId}.intake`;
  const share = generated.shareExtension;
  if (
    JSON.stringify(entitlements["com.apple.security.application-groups"]) !==
      JSON.stringify([group]) ||
    JSON.stringify(share?.entitlements) !==
      JSON.stringify({ "com.apple.security.application-groups": [group] })
  )
    fail("host and share extension must have exactly the intake App Group");
  const sharePoint = asObject(share?.infoPlist.NSExtension);
  const activation = asObject(sharePoint.NSExtensionAttributes).NSExtensionActivationRule;
  if (
    sharePoint.NSExtensionPointIdentifier !== "com.apple.share-services" ||
    sharePoint.NSExtensionPrincipalClass !== "$(PRODUCT_MODULE_NAME).ShareViewController" ||
    typeof activation !== "string" ||
    !activation.includes("SUBQUERY") ||
    activation.includes("TRUEPREDICATE") ||
    activation.includes("SupportsFileWithMaxCount") ||
    share?.infoPlist.OpenMapXIntakeAppGroup !== group ||
    infoPlist.OpenMapXIntakeAppGroup !== group
  )
    fail("share extension must use the bounded geographic activation predicate and derived group");
  if (
    !generated.pbxproj.includes("OpenMapXShareExtension.appex in Copy Files") ||
    !generated.pbxproj.includes("OpenMapXShareExtension/ShareExtension.entitlements")
  )
    fail("share extension must be embedded with its own entitlement file");
  const accessed = asObject(share?.privacy).NSPrivacyAccessedAPITypes;
  const reasons = (category: string, required: string[]) =>
    Array.isArray(accessed) &&
    accessed.some((entry) => {
      const value = asObject(entry);
      const declared = value.NSPrivacyAccessedAPITypeReasons;
      return (
        value.NSPrivacyAccessedAPIType === category &&
        Array.isArray(declared) &&
        required.every((reason) => declared.includes(reason))
      );
    });
  if (
    !reasons("NSPrivacyAccessedAPICategoryFileTimestamp", ["C617.1", "3B52.1"]) ||
    !reasons("NSPrivacyAccessedAPICategorySystemBootTime", ["35F9.1"])
  )
    fail(
      "share extension privacy manifest must declare local/selected file metadata and deadline reasons",
    );
  for (const [, settings] of generated.pbxproj.matchAll(/buildSettings = \{([\s\S]*?)\};/g)) {
    if (
      settings?.includes(`${expected.appId}.NavigationSurface`) &&
      settings.includes("CODE_SIGN_ENTITLEMENTS")
    )
      fail("navigation extension must not receive intake group entitlements");
  }
  const documents = infoPlist.CFBundleDocumentTypes;
  if (
    !Array.isArray(documents) ||
    JSON.stringify(asObject(documents[0]).LSItemContentTypes) !==
      JSON.stringify(["com.topografix.gpx", "public.geojson", "com.google.earth.kml"])
  )
    fail("document types must be exactly GPX, GeoJSON and KML");
  for (const key of FORBIDDEN_IOS_SHARING_KEYS) {
    if (key in infoPlist) fail(`${key} would expose the active session database`);
  }

  for (const key of FORBIDDEN_IOS_ENTITLEMENTS) {
    if (key in entitlements) fail(`entitlement ${key} enables a capability this app does not use`);
  }

  const associated = asStringArray(entitlements["com.apple.developer.associated-domains"]);
  if (expected.hasAppleTeamId) {
    const wanted = [`applinks:${expected.webHost}`, `webcredentials:${expected.webHost}`];
    if (!associated || associated.length !== wanted.length) {
      fail("associated domains must contain exactly applinks and webcredentials for the web host");
    } else {
      for (const domain of wanted) {
        if (!associated.includes(domain)) fail(`associated domains is missing ${domain}`);
      }
      if (associated.some((domain) => domain.includes("*"))) {
        fail("associated domains must not contain a wildcard");
      }
    }
  } else if (associated) {
    fail("a build without a real Apple Team ID must not declare associated domains");
  }
}

function checkAndroid(
  generated: GeneratedNativeSurface,
  expected: ExpectedNativeSurface,
  fail: (message: string) => void,
): void {
  const manifest = generated.androidManifest.manifest;
  const queries = manifest.queries as
    | Array<{
        intent?: Array<{ action?: Array<{ $: Record<string, string> }> }>;
      }>
    | undefined;
  if (
    !queries?.some((query) =>
      query.intent?.some((intent) =>
        intent.action?.some(
          (action) => action.$["android:name"] === "android.speech.RecognitionService",
        ),
      ),
    )
  ) {
    fail("Android speech RecognitionService visibility query is missing");
  }
  const permissionNodes = manifest["uses-permission"] ?? [];

  const counts = new Map<string, number>();
  for (const node of permissionNodes) {
    const name = node.$["android:name"];
    if (name === undefined) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  for (const [name, count] of counts) {
    if (count > 1) fail(`permission ${name} is declared ${count} times`);
  }
  for (const permission of REQUIRED_ANDROID_PERMISSIONS) {
    if (!counts.has(permission)) fail(`required permission ${permission} is missing`);
  }
  for (const node of permissionNodes) {
    const name = node.$["android:name"];
    const removed = node.$["tools:node"] === "remove";
    if (
      name !== undefined &&
      (FORBIDDEN_ANDROID_PERMISSIONS as readonly string[]).includes(name) &&
      !removed &&
      !(REQUIRED_ANDROID_PERMISSIONS as readonly string[]).includes(name)
    ) {
      fail(`permission ${name} must not be requested by this app`);
    }
  }

  const applications = manifest.application ?? [];
  if (applications.length !== 1) {
    fail(`expected exactly one <application> node, found ${applications.length}`);
  }
  for (const application of applications) {
    const cleartext = application.$["android:usesCleartextTraffic"];
    const expectCleartext = !expected.release && expected.usesCleartextOrigin;
    if (cleartext !== String(expectCleartext)) {
      fail(`android:usesCleartextTraffic is ${cleartext}, expected ${expectCleartext}`);
    }
    if (application.$["android:allowBackup"] !== "false") {
      fail("android:allowBackup must be false so an active session is never backed up");
    }
    if (application.$["android:dataExtractionRules"] !== DATA_EXTRACTION_RULES_RESOURCE) {
      fail("the application must reference the generated data extraction rules");
    }
    if (application.$["android:networkSecurityConfig"] !== "@xml/network_security_config") {
      fail("the application must reference the generated network security config");
    }
    if (application.$["android:debuggable"] === "true") {
      fail("a generated manifest must not force android:debuggable");
    }

    // A duplicated service would run twice; a duplicated location service would
    // mean two streams, which is the failure this architecture most guards
    // against.
    const services = (application.service ?? []) as Array<{ $: Record<string, string> }>;
    const serviceCounts = new Map<string, number>();
    for (const service of services) {
      const name = service.$["android:name"];
      if (name === undefined) continue;
      serviceCounts.set(name, (serviceCounts.get(name) ?? 0) + 1);
    }
    for (const [name, count] of serviceCounts) {
      if (count > 1) fail(`service ${name} is declared ${count} times`);
    }

    // An exported component with no intent filter is reachable by any app on
    // the device for no stated reason.
    const activities = (application.activity ?? []) as Array<{
      $: Record<string, string>;
      "intent-filter"?: unknown[];
    }>;
    const intake = activities.filter((a) => a.$["android:name"] === INTAKE_RECEIVER);
    const [receiver] = intake;
    if (
      intake.length !== 1 ||
      receiver?.$["android:noHistory"] !== "true" ||
      receiver.$["android:excludeFromRecents"] !== "true" ||
      receiver.$["android:taskAffinity"] !== "" ||
      receiver.$["android:launchMode"] !== "standard"
    )
      fail("intake receiver must be exactly one nonhistorical activity with no task affinity");
    for (const activity of activities.filter((a) => a.$["android:name"] !== INTAKE_RECEIVER)) {
      if (
        (activity["intent-filter"] ?? []).some((filter) =>
          /android.intent.action.SEND|"android:scheme":"content"/.test(JSON.stringify(filter)),
        )
      )
        fail(
          "share and content intents must target only the intake receiver, never the React task",
        );
    }
    for (const activity of activities) {
      if (
        activity.$["android:exported"] === "true" &&
        (activity["intent-filter"]?.length ?? 0) === 0
      ) {
        fail(`activity ${activity.$["android:name"]} is exported without an intent filter`);
      }
    }
    for (const service of services) {
      if (service.$["android:exported"] === "true") {
        fail(`service ${service.$["android:name"]} must not be exported`);
      }
    }
    const metaData = (application["meta-data"] ?? []) as Array<{ $: Record<string, string> }>;
    const updatesEnabled = metaData.find(
      (node) => node.$["android:name"] === "expo.modules.updates.ENABLED",
    );
    if (updatesEnabled && updatesEnabled.$["android:value"] !== "false") {
      fail("expo-updates must stay disabled: this app ships no OTA native bundle");
    }
    for (const node of metaData) {
      const name = node.$["android:name"];
      if (name && /EAS|eas\.projectId|expo\.modules\.updates\.EXPO_UPDATE_URL/.test(name)) {
        fail(`unexpected update-service metadata ${name}`);
      }
    }
  }

  if (generated.locationServiceForegroundType !== "location") {
    fail(
      `Expo's location service must declare android:foregroundServiceType="location", found ${
        generated.locationServiceForegroundType ?? "(none)"
      }`,
    );
  }

  if (generated.dataExtractionRules !== buildDataExtractionRulesXml()) {
    fail("the data extraction rules must exclude all app storage from backup and device transfer");
  }

  if (!/<base-config cleartextTrafficPermitted="false">/.test(generated.networkSecurityConfig)) {
    fail("the network security config must deny cleartext by default");
  }
  if (
    expected.release &&
    /cleartextTrafficPermitted="true"/.test(generated.networkSecurityConfig)
  ) {
    fail("a release network security config must permit no cleartext domain");
  }

  const gradleChecks: Array<[string, string]> = [
    ["android.minSdkVersion", String(expected.androidMinSdk)],
    ["android.compileSdkVersion", String(expected.androidCompileSdk)],
    ["android.targetSdkVersion", String(expected.androidTargetSdk)],
  ];
  for (const [key, want] of gradleChecks) {
    const actual = gradleProperty(generated.gradleProperties, key);
    if (actual !== want) fail(`${key} is ${actual ?? "(unset)"}, expected ${want}`);
  }
}

/**
 * Returns a human-readable failure for every policy violation. An empty array
 * means the generated projects match the committed configuration exactly.
 */
export function checkGeneratedNativeSurface(
  generated: GeneratedNativeSurface,
  expected: ExpectedNativeSurface,
): string[] {
  const failures: string[] = [];
  const fail = (message: string) => failures.push(message);
  checkIos(generated, expected, fail);
  checkAndroid(generated, expected, fail);
  return failures;
}

/**
 * The identifiers and booleans the CLI prints. Deliberately excludes anything
 * that could carry signing material, provisioning data, or a team identifier.
 */
export function summarizeGeneratedNativeSurface(
  generated: GeneratedNativeSurface,
  expected: ExpectedNativeSurface,
): Record<string, string | boolean> {
  const backgroundModes = asStringArray(generated.infoPlist.UIBackgroundModes) ?? [];
  return {
    appId: expected.appId,
    scheme: expected.scheme,
    webHost: expected.webHost,
    release: expected.release,
    iosDeploymentTarget: expected.iosDeploymentTarget,
    iosBackgroundModes: backgroundModes.join(","),
    iosAppBoundDomainsAbsent: !("WKAppBoundDomains" in generated.infoPlist),
    iosAssociatedDomains: Boolean(entitlementHasAssociatedDomains(generated.entitlements)),
    iosPushEntitlement: FORBIDDEN_IOS_ENTITLEMENTS.some((key) => key in generated.entitlements),
    androidLocationForegroundServiceType: generated.locationServiceForegroundType ?? "(none)",
    androidMinSdk: gradleProperty(generated.gradleProperties, "android.minSdkVersion") ?? "(unset)",
    androidTargetSdk:
      gradleProperty(generated.gradleProperties, "android.targetSdkVersion") ?? "(unset)",
    androidCleartextDenied: !/cleartextTrafficPermitted="true"/.test(
      generated.networkSecurityConfig,
    ),
  };
}

function entitlementHasAssociatedDomains(entitlements: Record<string, unknown>): boolean {
  return Array.isArray(entitlements["com.apple.developer.associated-domains"]);
}
