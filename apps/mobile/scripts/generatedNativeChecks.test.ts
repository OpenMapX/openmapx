import { describe, expect, it } from "vitest";
import type { AndroidManifestLike } from "../plugins/nativeConfigTransforms";
import {
  buildDataExtractionRulesXml,
  REQUIRED_ANDROID_PERMISSIONS,
} from "../plugins/nativeConfigTransforms";
import {
  intakeDocumentTypes,
  intakeReceiverDeclaration,
  intakeShareInfo,
} from "../plugins/withNativeIntake";
import {
  checkGeneratedNativeSurface,
  type ExpectedNativeSurface,
  type GeneratedNativeSurface,
  summarizeGeneratedNativeSurface,
} from "./generatedNativeChecks";

const EXPECTED: ExpectedNativeSurface = {
  release: true,
  appId: "org.openmapx.app",
  scheme: "openmapx",
  webHost: "openmapx.com",
  usesCleartextOrigin: false,
  hasAppleTeamId: true,
  iosDeploymentTarget: "16.4",
  androidMinSdk: 24,
  androidCompileSdk: 37,
  androidTargetSdk: 36,
};

it("rejects the legacy app lifecycle that crashes when built with the iOS 27 SDK", () => {
  const value = surface();
  delete value.infoPlist.UIApplicationSceneManifest;
  expect(checkGeneratedNativeSurface(value, EXPECTED)).toContainEqual(
    expect.stringContaining("scene lifecycle"),
  );
});

function androidManifest(): AndroidManifestLike {
  return {
    manifest: {
      $: { "xmlns:android": "http://schemas.android.com/apk/res/android" },
      queries: [
        { intent: [{ action: [{ $: { "android:name": "android.speech.RecognitionService" } }] }] },
      ],
      "uses-permission": [
        ...REQUIRED_ANDROID_PERMISSIONS.map((name) => ({ $: { "android:name": name } })),
        {
          $: {
            "android:name": "android.permission.FOREGROUND_SERVICE_MICROPHONE",
            "tools:node": "remove",
          },
        },
      ],
      application: [
        {
          $: {
            "android:name": ".MainApplication",
            "android:usesCleartextTraffic": "false",
            "android:allowBackup": "false",
            "android:dataExtractionRules": "@xml/data_extraction_rules",
            "android:networkSecurityConfig": "@xml/network_security_config",
          },
          activity: [intakeReceiverDeclaration()],
          "meta-data": [
            { $: { "android:name": "expo.modules.updates.ENABLED", "android:value": "false" } },
          ],
        },
      ],
    },
  };
}

function surface(): GeneratedNativeSurface {
  return {
    shareExtension: {
      infoPlist: intakeShareInfo("org.openmapx.app"),
      entitlements: { "com.apple.security.application-groups": ["group.org.openmapx.app.intake"] },
      privacy: {
        NSPrivacyAccessedAPITypes: [
          {
            NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryFileTimestamp",
            NSPrivacyAccessedAPITypeReasons: ["C617.1", "3B52.1"],
          },
          {
            NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategorySystemBootTime",
            NSPrivacyAccessedAPITypeReasons: ["35F9.1"],
          },
        ],
      },
    },
    navigationExtension: {
      NSExtension: { NSExtensionPointIdentifier: "com.apple.widgetkit-extension" },
      CFBundleVersion: "$(CURRENT_PROJECT_VERSION)",
      CFBundleShortVersionString: "$(MARKETING_VERSION)",
    },
    infoPlist: {
      LSSupportsOpeningDocumentsInPlace: true,
      CFBundleDocumentTypes: intakeDocumentTypes(),
      OpenMapXIntakeAppGroup: "group.org.openmapx.app.intake",
      NSMicrophoneUsageDescription:
        "OpenMapX uses the microphone for voice search when you tap the microphone button.",
      NSSpeechRecognitionUsageDescription:
        "OpenMapX links speech recognition for voice search; disabled on iOS.",
      NSSupportsLiveActivities: true,
      UIApplicationSceneManifest: {
        UIApplicationSupportsMultipleScenes: false,
        UISceneConfigurations: {
          UIWindowSceneSessionRoleApplication: [
            { UISceneDelegateClassName: "$(PRODUCT_MODULE_NAME).SceneDelegate" },
          ],
        },
      },
      UIBackgroundModes: ["location"],
      NSAppTransportSecurity: { NSAllowsArbitraryLoads: false },
      NSLocationWhenInUseUsageDescription:
        "OpenMapX uses your location to show where you are on the map and to guide you along a route you start.",
      NSLocationAlwaysAndWhenInUseUsageDescription:
        "OpenMapX uses your location in the background so navigation you have started keeps guiding you while the screen is locked. Tracking stops when you end navigation.",
      CFBundleURLTypes: [{ CFBundleURLSchemes: ["openmapx"] }],
      NSFileProtectionKey: "NSFileProtectionCompleteUntilFirstUserAuthentication",
    },
    entitlements: {
      "com.apple.security.application-groups": ["group.org.openmapx.app.intake"],
      "com.apple.developer.associated-domains": [
        "applinks:openmapx.com",
        "webcredentials:openmapx.com",
      ],
    },
    pbxproj:
      "PRODUCT_BUNDLE_IDENTIFIER = org.openmapx.app;\nPRODUCT_BUNDLE_IDENTIFIER = org.openmapx.app.NavigationSurface;\nPRODUCT_BUNDLE_IDENTIFIER = org.openmapx.app.ShareExtension;\nOpenMapXShareExtension.appex in Copy Files\nOpenMapXShareExtension/ShareExtension.entitlements\nIPHONEOS_DEPLOYMENT_TARGET = 16.4;\nAPPLICATION_EXTENSION_API_ONLY = YES;\nOpenMapXNavigationSurface.appex in Copy Files\n",
    podfileProperties: { "ios.deploymentTarget": "16.4" },
    androidManifest: androidManifest(),
    networkSecurityConfig: '<base-config cleartextTrafficPermitted="false">',
    dataExtractionRules: buildDataExtractionRulesXml(),
    gradleProperties: [
      "android.minSdkVersion=24",
      "android.compileSdkVersion=37",
      "android.targetSdkVersion=36",
    ].join("\n"),
    locationServiceForegroundType: "location",
  };
}

/** Applies a mutation to a fresh fixture and returns the resulting failures. */
function failuresAfter(
  mutate: (value: GeneratedNativeSurface) => void,
  expected: ExpectedNativeSurface = EXPECTED,
): string[] {
  const value = surface();
  mutate(value);
  return checkGeneratedNativeSurface(value, expected);
}

describe("checkGeneratedNativeSurface", () => {
  it("accepts a correctly generated release surface", () => {
    expect(checkGeneratedNativeSurface(surface(), EXPECTED)).toEqual([]);
  });
});

describe("iOS policy", () => {
  it("rejects a bundle identifier that does not match the build config", () => {
    expect(
      failuresAfter((value) => {
        value.pbxproj = value.pbxproj.replace("org.openmapx.app", "com.evil.app");
      }),
    ).toContainEqual(expect.stringContaining("bundle identifier"));
  });

  it("rejects unreviewed extra bundle identifiers", () => {
    expect(
      failuresAfter((value) => {
        value.pbxproj += "PRODUCT_BUNDLE_IDENTIFIER = org.openmapx.app.extra;\n";
      }),
    ).toContainEqual(
      expect.stringContaining("exactly app, navigation and share extension bundle identifiers"),
    );
  });

  it.each([
    [["openmapx.com"], "default host"],
    [["*.openmapx.com"], "wildcard"],
    [["openmapx.com", "cdn.openmapx.com"], "extra host"],
    [["openmapx.com.evil.example"], "lookalike host"],
  ])("rejects App-Bound Domains %j (%s)", (domains) => {
    expect(
      failuresAfter((value) => {
        value.infoPlist.WKAppBoundDomains = domains;
      }).length,
    ).toBeGreaterThan(0);
  });

  it("rejects an audio background mode", () => {
    const failures = failuresAfter((value) => {
      value.infoPlist.UIBackgroundModes = ["location", "audio"];
    });
    expect(failures).toContainEqual(expect.stringContaining("audio background mode"));
  });

  it("rejects a usage description for a resource the app never requests", () => {
    expect(
      failuresAfter((value) => {
        value.infoPlist.NSMotionUsageDescription = "Allow motion";
      }),
    ).toContainEqual(expect.stringContaining("NSMotionUsageDescription"));
  });

  it("rejects placeholder purpose strings", () => {
    expect(
      failuresAfter((value) => {
        value.infoPlist.NSLocationWhenInUseUsageDescription =
          "Allow $(PRODUCT_NAME) to access your location";
      }),
    ).toContainEqual(expect.stringContaining("placeholder"));
  });

  it("rejects arbitrary loads", () => {
    expect(
      failuresAfter((value) => {
        value.infoPlist.NSAppTransportSecurity = { NSAllowsArbitraryLoads: true };
      }),
    ).toContainEqual(expect.stringContaining("NSAllowsArbitraryLoads"));
  });

  it("rejects a release cleartext exception domain", () => {
    expect(
      failuresAfter((value) => {
        value.infoPlist.NSAppTransportSecurity = {
          NSAllowsArbitraryLoads: false,
          NSExceptionDomains: { "openmapx.com": {} },
        };
      }),
    ).toContainEqual(expect.stringContaining("exception domains"));
  });

  it("rejects an extra registered URL scheme", () => {
    expect(
      failuresAfter((value) => {
        value.infoPlist.CFBundleURLTypes = [
          { CFBundleURLSchemes: ["openmapx", "org.openmapx.app"] },
        ];
      }),
    ).toContainEqual(expect.stringContaining("CFBundleURLSchemes"));
  });

  it("rejects a push entitlement", () => {
    expect(
      failuresAfter((value) => {
        value.entitlements["aps-environment"] = "production";
      }),
    ).toContainEqual(expect.stringContaining("aps-environment"));
  });

  it("rejects associated domains for the wrong host", () => {
    expect(
      failuresAfter((value) => {
        value.entitlements["com.apple.developer.associated-domains"] = [
          "applinks:evil.example",
          "webcredentials:openmapx.com",
        ];
      }),
    ).toContainEqual(expect.stringContaining("applinks:openmapx.com"));
  });

  it("rejects associated domains in a build without a Team ID", () => {
    expect(failuresAfter(() => {}, { ...EXPECTED, hasAppleTeamId: false })).toContainEqual(
      expect.stringContaining("must not declare associated domains"),
    );
  });

  it("rejects a deployment target below the supported floor", () => {
    expect(
      failuresAfter((value) => {
        value.pbxproj = value.pbxproj.replace("16.4", "15.1");
        value.podfileProperties["ios.deploymentTarget"] = "15.1";
      }).length,
    ).toBeGreaterThan(0);
  });
});

describe("Android policy", () => {
  it("rejects a missing required permission", () => {
    expect(
      failuresAfter((value) => {
        value.androidManifest.manifest["uses-permission"] = value.androidManifest.manifest[
          "uses-permission"
        ]?.filter(
          (node) => node.$["android:name"] !== "android.permission.FOREGROUND_SERVICE_LOCATION",
        );
      }),
    ).toContainEqual(expect.stringContaining("FOREGROUND_SERVICE_LOCATION"));
  });

  it("rejects a duplicated permission declaration", () => {
    expect(
      failuresAfter((value) => {
        value.androidManifest.manifest["uses-permission"]?.push({
          $: { "android:name": "android.permission.ACCESS_FINE_LOCATION" },
        });
      }),
    ).toContainEqual(expect.stringContaining("declared 2 times"));
  });

  it("rejects a sensitive permission that is actually requested", () => {
    expect(
      failuresAfter((value) => {
        value.androidManifest.manifest["uses-permission"]?.push({
          $: { "android:name": "android.permission.FOREGROUND_SERVICE_MICROPHONE" },
        });
      }),
    ).toContainEqual(expect.stringContaining("FOREGROUND_SERVICE_MICROPHONE"));
  });

  it("rejects release cleartext traffic", () => {
    expect(
      failuresAfter((value) => {
        const application = value.androidManifest.manifest.application?.[0];
        if (application) application.$["android:usesCleartextTraffic"] = "true";
      }),
    ).toContainEqual(expect.stringContaining("usesCleartextTraffic"));
  });

  it("rejects an app that allows Android backup", () => {
    expect(
      failuresAfter((value) => {
        const application = value.androidManifest.manifest.application?.[0];
        if (application) application.$["android:allowBackup"] = "true";
      }),
    ).toContainEqual(expect.stringContaining("allowBackup"));
  });

  it("rejects an app that lets a device transfer copy its storage", () => {
    expect(
      failuresAfter((value) => {
        const application = value.androidManifest.manifest.application?.[0];
        if (application) delete application.$["android:dataExtractionRules"];
      }),
    ).toContainEqual(expect.stringContaining("data extraction rules"));
    expect(
      failuresAfter((value) => {
        value.dataExtractionRules = value.dataExtractionRules.replace(
          /<device-transfer>[\s\S]*<\/device-transfer>/,
          "",
        );
      }),
    ).toContainEqual(expect.stringContaining("device transfer"));
  });

  it("rejects a debuggable generated manifest", () => {
    expect(
      failuresAfter((value) => {
        const application = value.androidManifest.manifest.application?.[0];
        if (application) application.$["android:debuggable"] = "true";
      }),
    ).toContainEqual(expect.stringContaining("debuggable"));
  });

  it("rejects an enabled OTA update channel", () => {
    expect(
      failuresAfter((value) => {
        const application = value.androidManifest.manifest.application?.[0] as {
          "meta-data"?: Array<{ $: Record<string, string> }>;
        };
        application["meta-data"] = [
          { $: { "android:name": "expo.modules.updates.ENABLED", "android:value": "true" } },
        ];
      }),
    ).toContainEqual(expect.stringContaining("expo-updates"));
  });

  it("rejects a location service without the location foreground-service type", () => {
    expect(
      failuresAfter((value) => {
        value.locationServiceForegroundType = undefined;
      }),
    ).toContainEqual(expect.stringContaining("foregroundServiceType"));
  });

  it("rejects a network security config that permits cleartext in release", () => {
    expect(
      failuresAfter((value) => {
        value.networkSecurityConfig +=
          '<domain-config cleartextTrafficPermitted="true"><domain>evil.example</domain></domain-config>';
      }),
    ).toContainEqual(expect.stringContaining("no cleartext domain"));
  });

  it.each(["android.minSdkVersion", "android.compileSdkVersion", "android.targetSdkVersion"])(
    "rejects a wrong %s",
    (key) => {
      expect(
        failuresAfter((value) => {
          value.gradleProperties = value.gradleProperties.replace(
            new RegExp(`${key.replace(/\./g, "\\.")}=\\d+`),
            `${key}=21`,
          );
        }),
      ).toContainEqual(expect.stringContaining(key));
    },
  );
});

describe("summarizeGeneratedNativeSurface", () => {
  it("prints identifiers and booleans without any signing material", () => {
    const value = surface();
    const signing = "audit-private-signing-sentinel";
    value.pbxproj += `\nDEVELOPMENT_TEAM = ${signing}; CODE_SIGN_IDENTITY = ${signing};`;
    value.gradleProperties += `\nstorePassword=${signing}`;
    const summary = summarizeGeneratedNativeSurface(value, EXPECTED);
    expect(summary.appId).toBe("org.openmapx.app");
    expect(summary.iosPushEntitlement).toBe(false);
    expect(summary.androidCleartextDenied).toBe(true);
    const serialized = JSON.stringify(summary);
    for (const secret of [signing]) {
      expect(serialized).not.toContain(secret);
    }
  });
});

describe("storage and component exposure", () => {
  it("rejects a container without data protection", () => {
    expect(
      failuresAfter((value) => {
        delete value.infoPlist.NSFileProtectionKey;
      }),
    ).toContainEqual(expect.stringContaining("NSFileProtectionComplete"));
  });

  it.each(["UIFileSharingEnabled", "UISupportsDocumentBrowser"])(
    "rejects %s, which would expose the session database",
    (key) => {
      expect(
        failuresAfter((value) => {
          value.infoPlist[key] = true;
        }),
      ).toContainEqual(expect.stringContaining(key));
    },
  );

  it("rejects a duplicated service, which would mean two location streams", () => {
    expect(
      failuresAfter((value) => {
        const application = value.androidManifest.manifest.application?.[0] as {
          service?: Array<{ $: Record<string, string> }>;
        };
        application.service = [
          { $: { "android:name": "expo.modules.location.services.LocationTaskService" } },
          { $: { "android:name": "expo.modules.location.services.LocationTaskService" } },
        ];
      }),
    ).toContainEqual(expect.stringContaining("declared 2 times"));
  });

  it("rejects an exported service", () => {
    expect(
      failuresAfter((value) => {
        const application = value.androidManifest.manifest.application?.[0] as {
          service?: Array<{ $: Record<string, string> }>;
        };
        application.service = [
          { $: { "android:name": "com.example.Leaky", "android:exported": "true" } },
        ];
      }),
    ).toContainEqual(expect.stringContaining("must not be exported"));
  });

  it("rejects an exported activity with no intent filter", () => {
    expect(
      failuresAfter((value) => {
        const application = value.androidManifest.manifest.application?.[0] as {
          activity?: Array<{ $: Record<string, string>; "intent-filter"?: unknown[] }>;
        };
        application.activity = [{ $: { "android:name": ".Orphan", "android:exported": "true" } }];
      }),
    ).toContainEqual(expect.stringContaining("exported without an intent filter"));
  });

  it("accepts the launcher activity, which is exported on purpose", () => {
    expect(
      failuresAfter((value) => {
        const application = value.androidManifest.manifest.application?.[0] as {
          activity?: Array<{ $: Record<string, string>; "intent-filter"?: unknown[] }>;
        };
        application.activity = [
          ...(application.activity ?? []),
          {
            $: { "android:name": ".MainActivity", "android:exported": "true" },
            "intent-filter": [{}],
          },
        ];
      }),
    ).toEqual([]);
  });
});

it("requires the generated ActivityKit support flag", () => {
  const value = surface();
  delete value.infoPlist.NSSupportsLiveActivities;
  expect(checkGeneratedNativeSurface(value, EXPECTED)).toContainEqual(
    expect.stringContaining("NSSupportsLiveActivities"),
  );
});

it("rejects intake groups leaking to the navigation widget or broad extension entitlements", () => {
  const widget = surface();
  widget.pbxproj +=
    "\nbuildSettings = { PRODUCT_BUNDLE_IDENTIFIER = org.openmapx.app.NavigationSurface; CODE_SIGN_ENTITLEMENTS = Other.entitlements; };";
  expect(checkGeneratedNativeSurface(widget, EXPECTED)).toContainEqual(
    expect.stringContaining("navigation extension must not receive"),
  );
  const broad = surface();
  if (!broad.shareExtension) throw new Error("missing fixture");
  broad.shareExtension.entitlements["aps-environment"] = "development";
  expect(checkGeneratedNativeSurface(broad, EXPECTED)).toContainEqual(
    expect.stringContaining("exactly the intake App Group"),
  );
});
it("requires explicit opening-in-place true and a real extension privacy manifest", () => {
  const allowed = surface();
  allowed.infoPlist.LSSupportsOpeningDocumentsInPlace = false;
  expect(checkGeneratedNativeSurface(allowed, EXPECTED)).toContainEqual(
    expect.stringContaining("explicitly true"),
  );
  const missing = surface();
  if (!missing.shareExtension) throw new Error("missing fixture");
  missing.shareExtension.privacy = {};
  expect(checkGeneratedNativeSurface(missing, EXPECTED)).toContainEqual(
    expect.stringContaining("privacy manifest"),
  );
});
it("rejects missing selected-file metadata or deadline privacy reasons", () => {
  const value = surface();
  if (!value.shareExtension) throw new Error("missing fixture");
  value.shareExtension.privacy = {
    NSPrivacyAccessedAPITypes: [
      {
        NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryFileTimestamp",
        NSPrivacyAccessedAPITypeReasons: ["C617.1"],
      },
    ],
  };
  expect(checkGeneratedNativeSurface(value, EXPECTED)).toContainEqual(
    expect.stringContaining("privacy manifest"),
  );
});
it("rejects broad share activation rules", () => {
  const value = surface();
  if (!value.shareExtension) throw new Error("missing fixture");
  value.shareExtension.infoPlist.NSExtension = {
    NSExtensionPointIdentifier: "com.apple.share-services",
    NSExtensionAttributes: { NSExtensionActivationRule: "TRUEPREDICATE" },
  };
  expect(checkGeneratedNativeSurface(value, EXPECTED)).toContainEqual(
    expect.stringContaining("bounded geographic activation"),
  );
});

it("keeps intake out of the React task and receiver out of history", () => {
  const value = surface();
  const app = value.androidManifest.manifest.application?.[0];
  if (!app) throw new Error("missing fixture");
  const activities = app.activity as Array<{
    $: Record<string, string>;
    "intent-filter"?: unknown[];
  }>;
  const [receiver] = activities;
  if (!receiver) throw new Error("missing fixture activity");
  receiver.$["android:noHistory"] = "false";
  expect(checkGeneratedNativeSurface(value, EXPECTED)).toContainEqual(
    expect.stringContaining("nonhistorical activity"),
  );
  activities.push({
    $: { "android:name": ".MainActivity", "android:exported": "true" },
    "intent-filter": [{ action: [{ $: { "android:name": "android.intent.action.SEND" } }] }],
  });
  expect(checkGeneratedNativeSurface(value, EXPECTED)).toContainEqual(
    expect.stringContaining("never the React task"),
  );
});

it("requires speech service visibility", () => {
  expect(
    failuresAfter((value) => {
      delete value.androidManifest.manifest.queries;
    }),
  ).toContain("Android speech RecognitionService visibility query is missing");
});
