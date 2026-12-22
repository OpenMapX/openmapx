import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { readToolchains } from "./context.ts";
import {
  type ArtifactRecord,
  findSecretsInManifest,
  type ReleaseManifest,
} from "./release-manifest.ts";

export type ArtifactKind = "apk" | "aab" | "ipa";
export type VerificationTarget = "rehearsal" | "direct" | "candidate" | "distributed";
export interface ArtifactIdentity {
  file: ArtifactRecord;
  kind: ArtifactKind;
  appId: string;
  version: string;
  buildNumber: string;
  origin: string;
  protocol: number;
  commit: string;
  signer: string | null;
  appleAuthority: string | null;
  teamId: string | null;
  applicationIdentifier: string | null;
  noticesSha256: string;
  permissions: string[];
}
export interface BuildReceipt {
  format: 1;
  target: Exclude<VerificationTarget, "distributed">;
  kind: ArtifactKind;
  platform: "android" | "ios";
  attempt: string;
  manifest: ReleaseManifest;
  permissions: string[];
  noticesSha256: string;
}

const sha = /^[a-f0-9]{64}$/;
export function fingerprint(value: string | null | undefined): string | null {
  const clean = value?.replaceAll(":", "").toLowerCase();
  return clean && sha.test(clean) ? clean : null;
}

export function verifyArtifact(
  receipt: BuildReceipt,
  actual: ArtifactIdentity[],
  target: VerificationTarget,
) {
  const failures: string[] = [];
  const requireMatch = (ok: boolean, field: string) => {
    if (!ok) failures.push(field);
  };
  const { manifest: m, kind, platform } = receipt;
  const [artifact] = actual;
  const [expected] = m.artifacts;
  const distributed = target === "distributed";
  requireMatch(
    receipt.format === 1 &&
      ["candidate", "direct", "rehearsal"].includes(receipt.target) &&
      (distributed ? receipt.target === "candidate" : target === receipt.target),
    "target",
  );
  requireMatch(
    platform === "ios"
      ? kind === "ipa"
      : platform === "android" && (kind === "apk" || kind === "aab"),
    "platform",
  );
  requireMatch(receipt.target === "candidate" ? kind !== "apk" : kind === "apk", "build kind");
  requireMatch(m.schemaVersion === 1 && /^[a-zA-Z0-9_-]{1,80}$/.test(receipt.attempt), "receipt");
  if (receipt.target === "candidate") {
    const origin = URL.canParse(m.identity.origin) ? new URL(m.identity.origin) : null;
    requireMatch(
      !m.identity.appId.endsWith(".dev") &&
        origin?.protocol === "https:" &&
        origin.origin === m.identity.origin,
      "release identity",
    );
  }
  requireMatch(!m.git.dirty && /^[a-f0-9]{40}$/.test(m.git.commit), "clean commit");
  requireMatch(
    sha.test(m.generatedNativeHash ?? "") &&
      sha.test(m.surfaces.permissionsSha256) &&
      sha.test(m.surfaces.dataPracticesSha256),
    "native surface",
  );
  requireMatch(
    m.locks.some((lock) => lock.path === "pnpm-lock.yaml") &&
      m.locks.every((lock) => sha.test(lock.sha256) && lock.bytes > 0) &&
      !!m.toolchains.node,
    "build inputs",
  );
  requireMatch(findSecretsInManifest(m).length === 0, "private material");
  requireMatch(actual.length === 1 && m.artifacts.length === 1, "exactly one artifact");
  if (artifact && expected) {
    const { file } = artifact;
    requireMatch(
      artifact.kind === (distributed && platform === "android" ? "apk" : kind) &&
        file.path.endsWith(`.${artifact.kind}`),
      "kind",
    );
    requireMatch(
      sha.test(file.sha256) && file.bytes > 0 && sha.test(expected.sha256) && expected.bytes > 0,
      "artifact digest",
    );
    if (!distributed)
      requireMatch(
        file.path === expected.path &&
          file.sha256 === expected.sha256 &&
          file.bytes === expected.bytes,
        "artifact identity",
      );
    requireMatch(artifact.commit === m.git.commit, "source");
    requireMatch(
      artifact.appId === m.identity.appId && artifact.origin === m.identity.origin,
      "application identity",
    );
    requireMatch(
      artifact.version === m.version.marketingVersion &&
        artifact.buildNumber ===
          (platform === "ios" ? m.version.iosBuildNumber : String(m.version.androidVersionCode)),
      "version",
    );
    requireMatch(
      artifact.protocol === m.version.protocol.min && artifact.protocol === m.version.protocol.max,
      "protocol",
    );
    requireMatch(
      sha.test(receipt.noticesSha256) && artifact.noticesSha256 === receipt.noticesSha256,
      "notices",
    );
    requireMatch(
      receipt.permissions.length > 0 &&
        JSON.stringify(artifact.permissions) === JSON.stringify(receipt.permissions),
      "permissions",
    );
    const signing = m.publicSigning;
    if (platform === "ios") {
      const team = signing.appleTeamId;
      // The upload is signed by the developer. A delivered app must have
      // different bytes and Apple's own leaf, even when both share a Team ID.
      const authority = artifact.appleAuthority;
      requireMatch(
        distributed
          ? authority === "Apple iPhone OS Application Signing" && file.sha256 !== expected.sha256
          : /^(Apple Distribution|iPhone Distribution): .+$/.test(authority ?? ""),
        "Apple distribution channel",
      );
      requireMatch(
        !!team &&
          /^[A-Z0-9]{10}$/.test(team) &&
          artifact.teamId === team &&
          artifact.signer === team &&
          artifact.applicationIdentifier === `${team}.${m.identity.appId}`,
        "Apple signing identity",
      );
    } else if (target === "rehearsal") requireMatch(artifact.signer === null, "unsigned rehearsal");
    else {
      const upload = fingerprint(signing.uploadKeySha256);
      const play = fingerprint(signing.playAppSigningSha256);
      const direct = fingerprint(signing.directKeySha256);
      const signer = target === "direct" ? direct : distributed ? play : upload;
      if (target === "direct") requireMatch(direct !== upload && direct !== play, "test key");
      else requireMatch(!!upload && !!play && upload !== play, "Play identities");
      requireMatch(!!signer && artifact.signer === signer, "Android signing identity");
    }
  }
  return { status: failures.length ? ("blocked" as const) : ("verified" as const), failures };
}

const archiveSchema = z.strictObject({
  prefix: z.string(),
  signed: z.boolean(),
  noticesSha256: z.string().regex(sha),
  resource: z.strictObject({
    format: z.literal(1),
    origin: z.url(),
    protocol: z.number().int().positive(),
    commit: z.string().regex(/^[a-f0-9]{40}$/),
  }),
});
function command(tool: string, args: string[]) {
  try {
    return execFileSync(tool, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C" },
    }).trim();
  } catch {
    throw new Error(`${basename(tool)} failed or is unavailable`);
  }
}

function sdkTool(name: string) {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk) throw new Error("Set ANDROID_HOME for APK verification");
  return join(sdk, "build-tools", readToolchains().android.buildTools, name);
}

function javaTool(name: string) {
  if (!process.env.JAVA_HOME) throw new Error("Set JAVA_HOME for bundle verification");
  return join(process.env.JAVA_HOME, "bin", name);
}

function match(text: string, pattern: RegExp, field: string): string {
  const value = text.match(pattern)?.[1];
  if (!value) throw new Error(`Missing ${field} in signed artifact`);
  return value;
}

function readAndroid(file: string, kind: "apk" | "aab", signed: boolean) {
  let signer: string | null = null;
  let manifest: string;
  if (kind === "apk") {
    manifest = command(sdkTool("aapt2"), ["dump", "badging", file]);
    if (signed) {
      const certs = command(sdkTool("apksigner"), ["verify", "--print-certs", file]);
      const digests = [
        ...certs.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([a-f0-9]+)$/gim),
      ];
      signer = fingerprint(digests[0]?.[1]);
      if (digests.length !== 1 || !signer) throw new Error("Expected one APK signer");
    }
    if (manifest.includes("application-debuggable")) throw new Error("Debug APK");
  } else {
    const bundletool = process.env.OPENMAPX_BUNDLETOOL_JAR;
    if (
      !bundletool ||
      command(javaTool("java"), ["-jar", bundletool, "version"]) !==
        readToolchains().android.bundletool
    )
      throw new Error("Set OPENMAPX_BUNDLETOOL_JAR to the pinned bundletool");
    manifest = command(javaTool("java"), [
      "-jar",
      bundletool,
      "dump",
      "manifest",
      "--module=base",
      `--bundle=${file}`,
    ]);
    if (!signed || /android:debuggable="true"/.test(manifest))
      throw new Error("Unsigned or debug bundle");
    const result = command(javaTool("jarsigner"), ["-J-Duser.language=en", "-verify", file]);
    if (!result.includes("jar verified.") || /unsigned entries|treated as unsigned/i.test(result))
      throw new Error("Incomplete bundle signature");
    const certs = command(javaTool("keytool"), [
      "-J-Duser.language=en",
      "-printcert",
      "-jarfile",
      file,
    ]);
    if (/Signer #2/.test(certs)) throw new Error("Expected one upload signer");
    signer = fingerprint(match(certs, /SHA256:\s*([0-9A-F:]+)/i, "certificate"));
    if (!signer) throw new Error("Missing upload signer");
  }
  const apk = kind === "apk";
  const permissions = Array.from(
    manifest.matchAll(
      apk
        ? /^uses-permission[^:]*:\s*name='([^']+)'/gm
        : /<uses-permission[^>]*?android:name="([^"]+)"/g,
    ),
    (m) => m[1] as string,
  );
  return {
    appId: match(
      manifest,
      apk ? /^package: name='([^']+)'/m : /\bpackage="([^"]+)"/,
      "Android package",
    ),
    buildNumber: match(
      manifest,
      apk ? /versionCode='(\d+)'/ : /android:versionCode="(\d+)"/,
      "version code",
    ),
    version: match(
      manifest,
      apk ? /versionName='([^']+)'/ : /android:versionName="([^"]+)"/,
      "version name",
    ),
    signer,
    permissions: [...new Set(permissions)].sort(),
    appleAuthority: null,
    teamId: null,
    applicationIdentifier: null,
  };
}

function readIos(app: string, origin: string) {
  if (process.platform !== "darwin") throw new Error("IPA inspection requires macOS");
  const plist = JSON.parse(
    command("plutil", ["-convert", "json", "-o", "-", join(app, "Info.plist")]),
  );
  command("codesign", ["--verify", "--deep", "--strict", "-R=anchor apple generic", app]);
  const display = spawnSync("codesign", ["-dv", "--verbose=4", app], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (display.status !== 0) throw new Error("Missing iOS distribution signature");
  const appleAuthority = match(display.stderr, /^Authority=(.+)$/m, "Apple signing authority");
  const signer = match(display.stderr, /^TeamIdentifier=([A-Z0-9]{10})$/m, "Apple signing team");
  const xml = command("codesign", ["-d", "--entitlements", ":-", app]);
  const entitlements = JSON.parse(
    execFileSync("plutil", ["-convert", "json", "-o", "-", "-"], {
      input: xml,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }),
  );
  const domains = entitlements["com.apple.developer.associated-domains"];
  const host = new URL(origin).hostname;
  if (
    entitlements["get-task-allow"] ||
    !Array.isArray(domains) ||
    !domains.includes(`applinks:${host}`) ||
    !domains.includes(`webcredentials:${host}`)
  )
    throw new Error("Unexpected iOS entitlements");
  const permissions = [
    ...Object.keys(plist).filter((name) => name.endsWith("UsageDescription")),
    ...(plist.UIBackgroundModes ?? []),
  ].sort();
  return {
    appId: plist.CFBundleIdentifier,
    version: plist.CFBundleShortVersionString,
    buildNumber: plist.CFBundleVersion,
    signer,
    appleAuthority,
    teamId: entitlements["com.apple.developer.team-identifier"],
    applicationIdentifier: entitlements["application-identifier"],
    permissions,
  };
}

export async function readArtifactIdentity(
  path: string,
  kind: ArtifactKind,
): Promise<ArtifactIdentity> {
  const file = resolve(path);
  const before = lstatSync(file);
  if (!before.isFile() || !file.endsWith(`.${kind}`)) throw new Error("Invalid artifact file");
  const temp = mkdtempSync(join(tmpdir(), "openmapx-inspect-"));
  try {
    const result = spawnSync(
      "python3",
      ["-I", join(import.meta.dirname, "inspect-archive.py"), file, kind, temp],
      { encoding: "utf8", timeout: 180_000, maxBuffer: 16 * 1024 },
    );
    if (result.status !== 0)
      throw new Error(
        "Archive structure, content or manifest failed inspection. Check Python 3 and the build output.",
      );
    const { prefix, signed, resource, noticesSha256 } = archiveSchema.parse(
      JSON.parse(result.stdout),
    );
    const native =
      kind === "ipa"
        ? readIos(join(temp, prefix), resource.origin)
        : readAndroid(file, kind, signed);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    const after = lstatSync(file);
    if (before.ino !== after.ino || before.size !== after.size || before.ctimeMs !== after.ctimeMs)
      throw new Error("Artifact changed during inspection");
    return {
      file: { path: basename(file), sha256: hash.digest("hex"), bytes: after.size },
      kind,
      origin: resource.origin,
      protocol: resource.protocol,
      commit: resource.commit,
      noticesSha256,
      ...native,
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
