import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { APP_LINKS_SCRIPT, renderAppLinks, settingsForIdentities } from "./renderAppLinks";
import {
  ALLOWED_APPLINK_PATHS,
  checkAll,
  checkAppleAssociation,
  checkAssetLinks,
  checkIdentities,
  type LinkFinding,
  MAX_ASSOCIATION_BYTES,
  type PublicSigningIdentities,
} from "./storeLinks";

/**
 * These files fail quietly in production: the OS fetches them once, decides,
 * and moves on. A typo costs a release, and nothing in the app reports it. So
 * the checks are written against the two mistakes that actually happen — a
 * placeholder that parses fine and verifies against nothing, and the Android
 * upload key standing in for Google's app-signing certificate.
 */

const REAL: PublicSigningIdentities = {
  apple: {
    teamId: "ABCDE12345",
    applicationIdentifier: "ABCDE12345.org.openmapx.app",
    bundleIdentifier: "org.openmapx.app",
  },
  google: {
    packageName: "org.openmapx.app",
    playAppSigningSha256:
      "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99",
  },
  origin: "https://openmapx.com",
  scheme: "openmapx",
};

const PLACEHOLDER: PublicSigningIdentities = {
  apple: {
    teamId: "TEAM_ID",
    applicationIdentifier: "TEAM_ID.org.openmapx.app",
    bundleIdentifier: "org.openmapx.app",
  },
  google: {
    packageName: "org.openmapx.app",
    playAppSigningSha256: "REPLACE_WITH_SHA256_FINGERPRINT",
  },
  origin: "https://openmapx.com",
  scheme: "openmapx",
};

const errors = (findings: LinkFinding[]) =>
  findings.filter((finding) => finding.severity === "error");
const pending = (findings: LinkFinding[]) =>
  findings.filter((finding) => finding.severity === "pending");

const aasa = (details: unknown, credentials = [REAL.apple.applicationIdentifier]) =>
  JSON.stringify({ applinks: { details }, webcredentials: { apps: credentials } });

const goodDetails = [
  {
    appIDs: [REAL.apple.applicationIdentifier],
    components: ALLOWED_APPLINK_PATHS.map((path) => ({ "/": path })),
  },
];

describe("checkIdentities", () => {
  it("accepts a complete real identity", () => {
    expect(checkIdentities(REAL)).toEqual([]);
  });

  it("reports placeholders as pending, not as errors", () => {
    const findings = checkIdentities(PLACEHOLDER);

    // Failing here would mean the check can never pass until an external step
    // happens, so it would simply be turned off.
    expect(errors(findings)).toEqual([]);
    expect(pending(findings)).toHaveLength(2);
  });

  it("rejects a team id that is not a team id", () => {
    const findings = checkIdentities({
      ...REAL,
      apple: { ...REAL.apple, teamId: "SHORT", applicationIdentifier: "SHORT.org.openmapx.app" },
    });

    expect(errors(findings)).toHaveLength(1);
  });

  it("rejects an application identifier that does not match its parts", () => {
    const findings = checkIdentities({
      ...REAL,
      apple: { ...REAL.apple, applicationIdentifier: "ABCDE12345.org.somebody.else" },
    });

    expect(errors(findings)[0]?.message).toContain("ABCDE12345.org.openmapx.app");
  });

  it("rejects the upload key standing in for the app-signing certificate", () => {
    const findings = checkIdentities({
      ...REAL,
      google: { ...REAL.google, uploadKeySha256: REAL.google.playAppSigningSha256 },
    });

    // Both are 64 hex characters, so nothing about the value gives this away —
    // and links signed this way never verify.
    expect(errors(findings)[0]?.message).toContain("never verify");
  });

  it("rejects a fingerprint that is not one", () => {
    const findings = checkIdentities({
      ...REAL,
      google: { ...REAL.google, playAppSigningSha256: "not-a-fingerprint" },
    });

    expect(errors(findings)).toHaveLength(1);
  });
});

describe("checkAppleAssociation", () => {
  it("accepts the approved paths", () => {
    expect(checkAppleAssociation(aasa(goodDetails), REAL)).toEqual([]);
  });

  it("accepts the older paths array", () => {
    const details = [{ appID: REAL.apple.applicationIdentifier, paths: ALLOWED_APPLINK_PATHS }];

    expect(checkAppleAssociation(aasa(details), REAL)).toEqual([]);
  });

  it("rejects a wildcard path", () => {
    const details = [{ appIDs: [REAL.apple.applicationIdentifier], components: [{ "/": "/*" }] }];

    // A link that opens an unreviewed screen is a link nobody checked.
    expect(errors(checkAppleAssociation(aasa(details), REAL))[0]?.message).toContain("wildcard");
  });

  it("rejects a path nobody approved", () => {
    const details = [
      { appIDs: [REAL.apple.applicationIdentifier], components: [{ "/": "/admin" }] },
    ];

    expect(errors(checkAppleAssociation(aasa(details), REAL))[0]?.message).toContain("/admin");
  });

  it("requires the sign-in callback, without which the app can never finish signing in", () => {
    const details = [
      {
        appIDs: [REAL.apple.applicationIdentifier],
        components: ALLOWED_APPLINK_PATHS.filter((path) => path !== "/mobile-auth/callback").map(
          (path) => ({ "/": path }),
        ),
      },
    ];

    expect(errors(checkAppleAssociation(aasa(details), REAL))[0]?.message).toContain(
      "/mobile-auth/callback",
    );
  });

  it("rejects another app claiming our links", () => {
    const details = [{ appIDs: ["ZZZZZ99999.org.somebody.else"], components: [{ "/": "/" }] }];

    expect(errors(checkAppleAssociation(aasa(details), REAL))).not.toEqual([]);
  });

  it("reports missing applinks details", () => {
    // The state this repository was actually in: valid JSON, passkeys declared,
    // and no HTTPS link would ever have opened the app.
    const findings = checkAppleAssociation(
      JSON.stringify({ webcredentials: { apps: [REAL.apple.applicationIdentifier] } }),
      REAL,
    );

    expect(errors(findings)[0]?.message).toContain("no HTTPS link will ever open the app");
  });

  it("requires webcredentials for passkeys", () => {
    const findings = checkAppleAssociation(aasa(goodDetails, []), REAL);

    expect(errors(findings)[0]?.message).toContain("passkeys");
  });

  it("rejects an oversize document", () => {
    const findings = checkAppleAssociation("x".repeat(MAX_ASSOCIATION_BYTES + 1), REAL);

    expect(errors(findings)[0]?.message).toContain("128 KiB");
  });

  it("rejects invalid JSON", () => {
    expect(errors(checkAppleAssociation("{not json", REAL))).toHaveLength(1);
  });
});

describe("checkAssetLinks", () => {
  const statement = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify([
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: {
          namespace: "android_app",
          package_name: REAL.google.packageName,
          sha256_cert_fingerprints: [REAL.google.playAppSigningSha256],
        },
        ...overrides,
      },
    ]);

  it("accepts a correct statement", () => {
    expect(checkAssetLinks(statement(), REAL)).toEqual([]);
  });

  it("requires handle_all_urls", () => {
    const findings = checkAssetLinks(
      statement({ relation: ["delegate_permission/common.get_login_creds"] }),
      REAL,
    );

    expect(errors(findings)[0]?.message).toContain("handle_all_urls");
  });

  it("rejects another package being granted our links", () => {
    const raw = JSON.stringify([
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: {
          namespace: "android_app",
          package_name: "com.somebody.else",
          sha256_cert_fingerprints: [REAL.google.playAppSigningSha256],
        },
      },
    ]);

    // A decision nobody made on purpose.
    expect(
      errors(checkAssetLinks(raw, REAL)).some((f) => f.message.includes("com.somebody.else")),
    ).toBe(true);
  });

  it("rejects a fingerprint that is not the recorded one", () => {
    const raw = JSON.stringify([
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: {
          namespace: "android_app",
          package_name: REAL.google.packageName,
          sha256_cert_fingerprints: [
            "11:22:33:44:55:66:77:88:99:00:11:22:33:44:55:66:77:88:99:00:11:22:33:44:55:66:77:88:99:00:11:22",
          ],
        },
      },
    ]);

    expect(errors(checkAssetLinks(raw, REAL))[0]?.message).toContain("does not match");
  });

  it("reports a placeholder fingerprint as pending", () => {
    const raw = JSON.stringify([
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: {
          namespace: "android_app",
          package_name: PLACEHOLDER.google.packageName,
          sha256_cert_fingerprints: ["REPLACE_WITH_SHA256_FINGERPRINT"],
        },
      },
    ]);

    expect(errors(checkAssetLinks(raw, PLACEHOLDER))).toEqual([]);
    expect(pending(checkAssetLinks(raw, PLACEHOLDER))).toHaveLength(1);
  });

  it("rejects a non-array document", () => {
    expect(errors(checkAssetLinks("{}", REAL))[0]?.message).toContain("array");
  });
});

describe("the well-known service's rendered association files", () => {
  const settings = settingsForIdentities(REAL, { apple: true, google: true });

  it("claim nothing when no app identity is configured", () => {
    const files = renderAppLinks({});

    expect(JSON.parse(files.apple)).toEqual({
      applinks: { details: [] },
      webcredentials: { apps: [] },
    });
    expect(JSON.parse(files.assetlinks)).toEqual([]);
  });

  it("match the configured identities and claim the sign-in callback", () => {
    const files = renderAppLinks(settings);

    expect(checkAll(REAL, files)).toEqual([]);
    expect(files.apple).toContain('"/mobile-auth/callback"');
  });

  it("list every configured bundle and package, such as a development build's", () => {
    const files = renderAppLinks({
      ...settings,
      MOBILE_IOS_BUNDLE_IDS: "org.openmapx.app, org.openmapx.app.dev",
      MOBILE_ANDROID_PACKAGES: "org.openmapx.app,org.openmapx.app.dev",
    });

    expect(JSON.parse(files.apple).webcredentials.apps).toEqual([
      "ABCDE12345.org.openmapx.app",
      "ABCDE12345.org.openmapx.app.dev",
    ]);
    expect(
      JSON.parse(files.assetlinks).map(
        (statement: { target: { package_name: string } }) => statement.target.package_name,
      ),
    ).toEqual(["org.openmapx.app", "org.openmapx.app.dev"]);
  });

  it("never glob-expands a list value into file names", () => {
    const dir = mkdtempSync(join(tmpdir(), "openmapx-app-links-glob-"));
    try {
      // A file whose name would pass as a bundle identifier if `*` expanded.
      writeFileSync(join(dir, "org.example.app"), "");
      const env = {
        PATH: process.env.PATH,
        NODE_ENV: process.env.NODE_ENV,
        OPENMAPX_APP_LINKS_DIR: join(dir, "out"),
        MOBILE_APPLE_TEAM_ID: "ABCDE12345",
        MOBILE_IOS_BUNDLE_IDS: "*",
      };
      expect(() =>
        execFileSync("sh", [APP_LINKS_SCRIPT], { cwd: dir, env, stdio: "pipe" }),
      ).toThrow();
      expect(existsSync(join(dir, "out", "apple-app-site-association"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [{ MOBILE_APPLE_TEAM_ID: "ABCDE12345" }, "MOBILE_IOS_BUNDLE_IDS"],
    [{ MOBILE_IOS_BUNDLE_IDS: "org.openmapx.app" }, "MOBILE_APPLE_TEAM_ID"],
    [
      { MOBILE_APPLE_TEAM_ID: "abcde12345", MOBILE_IOS_BUNDLE_IDS: "org.openmapx.app" },
      "ten uppercase",
    ],
    [{ MOBILE_APPLE_TEAM_ID: "ABCDE12345", MOBILE_IOS_BUNDLE_IDS: "app" }, "bundle identifier"],
    [{ MOBILE_ANDROID_PACKAGES: "org.openmapx.app" }, "MOBILE_ANDROID_CERT_SHA256"],
    [
      { MOBILE_ANDROID_PACKAGES: "org.openmapx.app", MOBILE_ANDROID_CERT_SHA256: "AA:BB" },
      "fingerprints",
    ],
    [{ ...settings, MOBILE_IOS_BUNDLE_IDS: 'org.openmapx.app","x' }, "bundle identifier"],
  ])("refuse a partial or malformed configuration %#", (input, message) => {
    expect(() => renderAppLinks(input)).toThrow(message);
  });
});

describe("strict association checks", () => {
  it("requires a certificate, an app claiming the callback and both association files", () => {
    expect(
      errors(
        checkAssetLinks(
          JSON.stringify([
            {
              relation: ["delegate_permission/common.handle_all_urls"],
              target: {
                namespace: "android_app",
                package_name: REAL.google.packageName,
                sha256_cert_fingerprints: [],
              },
            },
          ]),
          REAL,
        ),
      ),
    ).not.toEqual([]);
    expect(
      errors(
        checkAppleAssociation(
          JSON.stringify({
            applinks: { details: [{ components: [{ "/": "/mobile-auth/callback" }] }] },
            webcredentials: { apps: [REAL.apple.applicationIdentifier] },
          }),
          REAL,
        ),
      ),
    ).not.toEqual([]);
    expect(errors(checkAll(REAL, {}, "candidate"))).not.toEqual([]);
  });
  it("blocks placeholders for release targets but reports development status separately", () => {
    expect(errors(checkAll(PLACEHOLDER, {}))).toEqual([]);
    for (const target of ["candidate", "distributed"] as const) {
      expect(errors(checkAll(PLACEHOLDER, {}, target))).not.toEqual([]);
    }
  });
});

it.each([
  {
    args: [],
    origin: "https://maps.example.org",
    error: "Association origin must match OPENMAPX_MOBILE_WEB_ORIGIN",
  },
  { args: [], origin: "http://openmapx.com", error: "release origins require HTTPS" },
  { args: ["--local"], origin: REAL.origin, error: "Supply a directory for --local" },
])("stops before fetching on $error", async ({ args, origin, error }) => {
  const request = vi.fn().mockRejectedValue(new Error("Unexpected request"));
  const argv = process.argv;
  vi.resetModules();
  process.argv = ["node", "assert-store-links.mts", ...args];
  vi.stubGlobal("fetch", request);
  vi.stubEnv("OPENMAPX_MOBILE_WEB_ORIGIN", origin);
  try {
    await expect(import("./assert-store-links.mts")).rejects.toThrow(error);
    expect(request).not.toHaveBeenCalled();
  } finally {
    process.argv = argv;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

describe("candidate signing records", () => {
  it("requires both issued key fingerprints, a clean enrollment status, and a public HTTPS origin", () => {
    const files = renderAppLinks(settingsForIdentities(REAL, { apple: true, google: true }));
    const issued = {
      ...REAL,
      status: "enrolled",
      google: { ...REAL.google, uploadKeySha256: "f".repeat(64) },
    };
    expect(errors(checkAll(issued, files, "candidate"))).toEqual([]);
    for (const record of [
      REAL,
      { ...issued, status: "pending-enrollment" },
      { ...issued, origin: "http://localhost" },
    ]) {
      expect(errors(checkAll(record, files, "candidate"))).not.toEqual([]);
    }
  });
});
