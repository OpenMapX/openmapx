import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { diffPermissionSurface } from "../compliance/permissions.ts";
import { readMobileConfig } from "../config/mobileConfig.ts";
import { expectedNativeSurface } from "../scripts/expectedNativeSurface.ts";
import { checkGeneratedNativeSurface } from "../scripts/generatedNativeChecks.ts";
import {
  hashNormalizedSurface,
  normalizeGeneratedNativeSurface,
} from "../scripts/normalizeGeneratedNative.ts";
import {
  expoLocationManifestPaths,
  readGeneratedNativeSurface,
} from "../scripts/readGeneratedNative.ts";
import type { PublicSigningIdentities } from "../scripts/storeLinks.ts";
import {
  type BuildReceipt,
  fingerprint,
  readArtifactIdentity,
  verifyArtifact,
} from "./artifact-identity.ts";
import {
  buildDirectory,
  gitState,
  identity,
  mobileRoot,
  nativeLocks,
  readToolchains,
  readVersion,
} from "./context.ts";
import { checkGeneratedIdentity } from "./generated-identity.ts";
import { buildReleaseManifest, type ReleaseManifest, sha256 } from "./release-manifest.ts";
import { compareSemver } from "./schema.ts";

function read(path: string) {
  return readFileSync(join(mobileRoot, path), "utf8");
}

function toolchainVersions(kind: BuildReceipt["kind"]) {
  const pins = readToolchains();
  const version = (name: string) =>
    JSON.parse(read(`node_modules/${name}/package.json`)).version as string;
  const versions: Record<string, string> = {
    node: process.versions.node,
    pnpm: execFileSync("pnpm", ["--version"], { encoding: "utf8" }).trim(),
    expo: version("expo"),
    reactNative: version("react-native"),
  };
  if (
    compareSemver(process.versions.node, pins.node.replace(/^>=/, "")) < 0 ||
    versions.pnpm !== pins.pnpm ||
    versions.reactNative !== pins.reactNative ||
    versions.expo?.split(".")[0] !== pins.expoSdk
  )
    throw new Error("Mobile toolchains disagree with release/toolchains.json");
  if (kind === "ipa") {
    const xcode = execFileSync("xcodebuild", ["-version"], { encoding: "utf8" }).trim();
    const number = xcode.match(/^Xcode ([\d.]+)/)?.[1];
    if (!number || compareSemver(number, pins.ios.xcode.replace(/^>=/, "")) < 0)
      throw new Error("Check Xcode against release/toolchains.json");
    versions.xcode = xcode;
  } else {
    if (!process.env.JAVA_HOME) throw new Error("Set JAVA_HOME to a supported JDK");
    const java = spawnSync(join(process.env.JAVA_HOME, "bin/java"), ["-version"], {
      encoding: "utf8",
    });
    const number = java.stderr?.match(/version "([\d._+-]+)"/)?.[1];
    if (
      java.status !== 0 ||
      !number ||
      !pins.android.javaMajor.includes(Number(number.split(".")[0]))
    )
      throw new Error("Check JAVA_HOME against release/toolchains.json");
    versions.java = number;
    versions.buildTools = pins.android.buildTools;
    if (kind === "aab") versions.bundletool = pins.android.bundletool;
  }
  return versions;
}

function publicIdentities(): PublicSigningIdentities {
  return JSON.parse(read("release/public-signing-identities.json"));
}

export function assertLinks(
  target: "candidate" | "distributed" | "development",
  manifest?: ReleaseManifest,
) {
  const issued = publicIdentities();
  if (manifest) {
    const { identity: app, publicSigning: signing } = manifest;
    if (
      issued.origin !== app.origin ||
      issued.scheme !== app.scheme ||
      issued.google.packageName !== app.appId ||
      issued.apple.bundleIdentifier !== app.appId ||
      issued.apple.teamId !== signing.appleTeamId ||
      fingerprint(issued.google.playAppSigningSha256) !== signing.playAppSigningSha256 ||
      fingerprint(issued.google.uploadKeySha256) !== signing.uploadKeySha256
    ) {
      throw new Error("Association identities differ from the build receipt");
    }
  }
  execFileSync(
    "pnpm",
    [
      "exec",
      "tsx",
      "scripts/assert-store-links.mts",
      ...(target === "distributed"
        ? ["--distributed"]
        : target === "candidate"
          ? ["--candidate", "--render"]
          : ["--render"]),
    ],
    { cwd: mobileRoot, stdio: "inherit" },
  );
}

async function nativeInputs() {
  const generated = await readGeneratedNativeSurface(
    mobileRoot,
    expoLocationManifestPaths(mobileRoot),
  );
  const findings = checkGeneratedNativeSurface(generated, expectedNativeSurface(process.env));
  if (findings.length)
    throw new Error("Generated native policy check failed. Run assert-generated-native.mts.");
  return {
    generatedNativeHash: hashNormalizedSurface(normalizeGeneratedNativeSurface(generated)),
    noticesSha256: checkGeneratedIdentity(mobileRoot, generated),
  };
}

/** Capture the clean inputs before the build and check them again before issuing the receipt. */
export async function beginBuild(kind: BuildReceipt["kind"], target: BuildReceipt["target"]) {
  const git = gitState();
  if (git.dirty)
    throw new Error("A mobile build requires a clean worktree, including untracked sources");
  const config = readMobileConfig(process.env);
  const issued = publicIdentities();
  const publicSigning = {
    appleTeamId: target === "candidate" ? issued.apple.teamId : null,
    playAppSigningSha256: fingerprint(issued.google.playAppSigningSha256),
    uploadKeySha256: fingerprint(issued.google.uploadKeySha256),
    directKeySha256:
      target === "direct" ? fingerprint(process.env.OPENMAPX_ANDROID_TEST_SHA256) : null,
  };
  if (target === "candidate") {
    assertLinks("candidate");
    if (
      !config.release ||
      config.appleTeamId !== issued.apple.teamId ||
      config.appId !== issued.apple.bundleIdentifier ||
      config.appId !== issued.google.packageName ||
      config.scheme !== issued.scheme ||
      config.webOrigin !== issued.origin ||
      !publicSigning.uploadKeySha256
    )
      throw new Error("Set the enrolled release identities and OPENMAPX_MOBILE_RELEASE=1");
  }
  if (
    target === "direct" &&
    (!publicSigning.directKeySha256 ||
      [publicSigning.uploadKeySha256, publicSigning.playAppSigningSha256].includes(
        publicSigning.directKeySha256,
      ))
  )
    throw new Error("Set OPENMAPX_ANDROID_TEST_SHA256 to a separate test key fingerprint");
  const toolchains = toolchainVersions(kind);
  const native = await nativeInputs();
  const locks = nativeLocks();
  const version = readVersion();
  const platform = kind === "ipa" ? "ios" : "android";
  const attempt = randomUUID();
  const buildNumber =
    platform === "ios" ? version.iosBuildNumber : String(version.androidVersionCode);
  const output = buildDirectory({ commit: git.commit, platform, buildNumber, kind, attempt });
  return {
    output,
    async finish(built: string) {
      const path = join(output, basename(built));
      copyFileSync(built, path, constants.COPYFILE_EXCL);
      const artifact = await readArtifactIdentity(path, kind);
      const after = gitState();
      if (
        after.dirty ||
        after.commit !== git.commit ||
        JSON.stringify(native) !== JSON.stringify(await nativeInputs()) ||
        JSON.stringify(locks) !== JSON.stringify(nativeLocks())
      )
        throw new Error("Build inputs changed");
      const permissions = artifact.permissions;
      const violations = diffPermissionSurface(
        platform === "ios"
          ? {
              iosUsageDescriptionKeys: permissions.filter((id) => id.endsWith("UsageDescription")),
              iosBackgroundModes: permissions.filter((id) => !id.endsWith("UsageDescription")),
            }
          : { androidPermissions: permissions },
      );
      for (const violation of violations)
        console.warn("[mobile] permission review required", violation.kind, violation.id);
      if (violations.length && target !== "rehearsal")
        throw new Error("Packaged permissions differ from the reviewed surface");
      const manifest = buildReleaseManifest({
        nowMs: Date.now(),
        git,
        version: {
          marketingVersion: version.marketingVersion,
          androidVersionCode: version.androidVersionCode,
          iosBuildNumber: version.iosBuildNumber,
          channel: version.channel,
          protocol: version.protocol,
        },
        identity: identity(),
        toolchains,
        locks,
        generatedNativeHash: native.generatedNativeHash,
        permissionsSource: read("compliance/permissions.ts"),
        dataPracticesSource: read("compliance/data-practices.json"),
        publicSigning,
        artifacts: [artifact.file],
      });
      const receipt: BuildReceipt = {
        format: 1,
        attempt,
        platform,
        kind,
        target,
        manifest,
        permissions,
        noticesSha256: native.noticesSha256,
      };
      const result = verifyArtifact(receipt, [artifact], target);
      if (result.status !== "verified" || readdirSync(output).length !== 1)
        throw new Error(`Build blocked: ${result.failures.join(", ")}`);
      const record = `${JSON.stringify(receipt, null, 2)}\n`;
      const receiptPath = join(output, "receipt.json");
      writeFileSync(receiptPath, record, { flag: "wx", mode: 0o444 });
      console.log("[mobile] Built", target, artifact.file.path);
      console.log("[mobile] Receipt", receiptPath);
      console.log("[mobile] Receipt SHA-256", sha256(record));
    },
  };
}
