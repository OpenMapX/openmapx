import { execFileSync, spawnSync } from "node:child_process";
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ArtifactIdentity,
  type BuildReceipt,
  readArtifactIdentity,
  verifyArtifact,
} from "./artifact-identity";
import { buildDirectory } from "./context";
import { buildReleaseManifest } from "./release-manifest";

const temporary: string[] = [];
const directory = () => {
  const root = mkdtempSync(join(tmpdir(), "openmapx-artifacts-"));
  temporary.push(root);
  return root;
};
afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
});

const digest = "a".repeat(64),
  commit = "b".repeat(40),
  play = "c".repeat(64),
  upload = "d".repeat(64);
const file = { path: "app-release.aab", bytes: 1000, sha256: digest };
const actual: ArtifactIdentity = {
  kind: "aab",
  file,
  appId: "org.openmapx.app",
  version: "1.0.0",
  buildNumber: "1",
  origin: "https://openmapx.com",
  protocol: 5,
  commit,
  signer: upload,
  noticesSha256: digest,
  permissions: ["android.permission.INTERNET"],
  appleAuthority: null,
  teamId: null,
  applicationIdentifier: null,
};
const receipt: BuildReceipt = {
  format: 1,
  target: "candidate",
  kind: "aab",
  platform: "android",
  attempt: "build-01",
  noticesSha256: digest,
  permissions: actual.permissions,
  manifest: buildReleaseManifest({
    nowMs: 1000,
    git: { commit, dirty: false, tag: null },
    version: {
      marketingVersion: "1.0.0",
      iosBuildNumber: "5",
      androidVersionCode: 1,
      protocol: { min: 5, max: 5 },
      channel: "beta",
    },
    identity: { appId: "org.openmapx.app", origin: "https://openmapx.com", scheme: "openmapx" },
    toolchains: { node: "26.15.1", java: "17" },
    locks: [{ path: "pnpm-lock.yaml", bytes: 123, sha256: digest }],
    generatedNativeHash: digest,
    permissionsSource: "allowed",
    dataPracticesSource: "privacy",
    publicSigning: { appleTeamId: null, playAppSigningSha256: play, uploadKeySha256: upload },
    artifacts: [file],
  }),
};

describe("artifact identity", () => {
  it("rejects a hard-linked receipt before using its contents", () => {
    const root = directory();
    const path = join(root, "receipt.json");
    writeFileSync(path, JSON.stringify(receipt));
    linkSync(path, join(directory(), "alias"));
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "release/verify-artifact.mts", "--receipt", path],
      { cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Build receipt must have exactly one link");
  });

  it("isolates each attempt and counter even at the same marketing version", () => {
    const root = directory();
    const input = {
      commit,
      platform: "android",
      kind: "aab",
      buildNumber: "1",
      attempt: "build-01",
    } as const;
    const first = buildDirectory(input, root);
    expect(() => buildDirectory(input, root)).toThrow();
    expect(buildDirectory({ ...input, buildNumber: "2" }, root)).not.toBe(first);
    expect(() => buildDirectory({ ...input, attempt: "../other" }, root)).toThrow();
  });
  it.each(["apk", "ipa", "aab"] as const)(
    "rejects an arbitrary renamed ZIP as %s",
    async (kind) => {
      const dir = directory();
      writeFileSync(join(dir, "anything.txt"), "arbitrary");
      const file = join(dir, kind === "apk" ? "previous.apk" : `current.${kind}`);
      execFileSync("zip", ["-q", file, "anything.txt"], { cwd: dir });
      await expect(readArtifactIdentity(file, kind)).rejects.toThrow(
        /structure|manifest|application/i,
      );
    },
  );
  it("matches the counter, source, permission surface, notices and upload signer", () => {
    expect(verifyArtifact(receipt, [actual], "candidate").status).toBe("verified");
    for (const delta of [
      { kind: "apk" as const },
      { appId: "com.other.app" },
      { buildNumber: "2" },
      { version: "1.0.1" },
      { origin: "https://other.invalid" },
      { protocol: 4 },
      { commit: "e".repeat(40) },
      { signer: play },
      { signer: null },
      { file: { ...file, sha256: play } },
      { file: { ...file, path: "previous.aab" } },
      { noticesSha256: play },
      { permissions: [] },
    ])
      expect(
        verifyArtifact(receipt, [{ ...actual, ...delta }], "candidate").status,
        JSON.stringify(delta),
      ).toBe("blocked");
    for (const files of [[], [actual, actual]])
      expect(verifyArtifact(receipt, files, "candidate").status).toBe("blocked");
    const bad = structuredClone(receipt);
    bad.manifest.generatedNativeHash = "";
    expect(verifyArtifact(bad, [actual], "candidate").status).toBe("blocked");
  });
  it("does not turn a rehearsal into a candidate and requires the distributed signer for Play", () => {
    const rehearsal = {
      ...receipt,
      target: "rehearsal" as const,
      kind: "apk" as const,
      manifest: { ...receipt.manifest, artifacts: [{ ...file, path: "app-release-unsigned.apk" }] },
    };
    const apk = {
      ...actual,
      kind: "apk" as const,
      file: { ...file, path: "app-release-unsigned.apk" },
      signer: null,
    };
    expect(verifyArtifact(rehearsal, [apk], "rehearsal").status).toBe("verified");
    expect(verifyArtifact(rehearsal, [apk], "candidate").status).toBe("blocked");
    const pending = structuredClone(receipt);
    pending.manifest.publicSigning.playAppSigningSha256 = null;
    const distributed = {
      ...apk,
      signer: play,
      file: { ...file, path: "base.apk", sha256: "f".repeat(64) },
    };
    expect(verifyArtifact(pending, [distributed], "distributed").status).toBe("blocked");
    expect(
      verifyArtifact(receipt, [{ ...distributed, signer: upload }], "distributed").status,
    ).toBe("blocked");
    expect(verifyArtifact(receipt, [distributed], "distributed").status).toBe("verified");
  });
});

describe("signed targets", () => {
  it("binds the distribution team and entitlement to the exact Apple bundle", () => {
    const candidate = structuredClone(receipt);
    candidate.kind = "ipa";
    candidate.platform = "ios";
    const team = "ABCDE12345";
    candidate.manifest.publicSigning.appleTeamId = team;
    const archive = { ...file, path: "OpenMapX.ipa" };
    candidate.manifest.artifacts = [archive];
    const ipa = {
      ...actual,
      kind: "ipa" as const,
      buildNumber: "5",
      file: archive,
      signer: team,
      appleAuthority: "Apple Distribution: Test Team (ABCDE12345)",
      teamId: team,
      applicationIdentifier: `${team}.${actual.appId}`,
    };
    expect(verifyArtifact(candidate, [ipa], "candidate").status).toBe("verified");
    const delivered = {
      ...ipa,
      appleAuthority: "Apple iPhone OS Application Signing",
      file: { ...archive, sha256: "e".repeat(64) },
    };
    expect(verifyArtifact(candidate, [ipa], "distributed").status).toBe("blocked");
    expect(verifyArtifact(candidate, [delivered], "distributed").status).toBe("verified");
    for (const delta of [
      { file: archive },
      { appleAuthority: ipa.appleAuthority },
      { appleAuthority: "Apple iPhone OS Application Signing (other)" },
      { teamId: null },
    ])
      expect(verifyArtifact(candidate, [{ ...delivered, ...delta }], "distributed").status).toBe(
        "blocked",
      );
    for (const delta of [
      { appleAuthority: delivered.appleAuthority },
      { appleAuthority: "Apple Development: Test Team (ABCDE12345)" },
      { teamId: null },
      { signer: null },
      { applicationIdentifier: `${team}.other.app` },
      { buildNumber: "4" },
    ]) {
      expect(verifyArtifact(candidate, [{ ...ipa, ...delta }], "candidate").status).toBe("blocked");
    }
  });
  it("requires a distinct direct-test certificate and never upgrades it to a store claim", () => {
    const direct = structuredClone(receipt);
    direct.target = "direct";
    direct.kind = "apk";
    direct.manifest.publicSigning.directKeySha256 = digest;
    const archive = { ...file, path: "app-release.apk" };
    direct.manifest.artifacts = [archive];
    const apk = { ...actual, kind: "apk" as const, file: archive, signer: digest };
    expect(verifyArtifact(direct, [apk], "direct").status).toBe("verified");
    expect(verifyArtifact(direct, [apk], "distributed").status).toBe("blocked");
    direct.manifest.publicSigning.directKeySha256 = upload;
    expect(verifyArtifact(direct, [{ ...apk, signer: upload }], "direct").status).toBe("blocked");
  });
  it("blocks a candidate whose own receipt describes a development identity", () => {
    for (const delta of [{ appId: "org.openmapx.app.dev" }, { origin: "http://localhost:3000" }]) {
      const candidate = structuredClone(receipt);
      Object.assign(candidate.manifest.identity, delta);
      expect(verifyArtifact(candidate, [{ ...actual, ...delta }], "candidate").status).toBe(
        "blocked",
      );
    }
  });
});

it("accepts case-distinct compiled Android resource names but refuses duplicate resources and ambiguous identities", () => {
  const dir = directory();
  const apk = join(dir, "test.apk");
  const check = (extra: string) => {
    execFileSync("python3", [
      "-I",
      "-c",
      `
import sys, zipfile, warnings
warnings.filterwarnings("ignore", category=UserWarning)
with zipfile.ZipFile(sys.argv[1],"w") as a:
 a.writestr("AndroidManifest.xml",b"manifest")
 a.writestr("classes.dex",b"dex"+bytes([10]))
 a.writestr("assets/openmapx-build.json",b"{}")
 a.writestr("assets/openmapx-notices.json",b"[]")
 a.writestr("res/2F.xml",b"a")
 a.writestr(sys.argv[2],b"b")
`,
      apk,
      extra,
    ]);
    return execFileSync(
      "python3",
      ["-I", join(import.meta.dirname, "inspect-archive.py"), apk, "apk", dir],
      { stdio: "pipe", encoding: "utf8" },
    );
  };
  expect(JSON.parse(check("res/2f.xml"))).toMatchObject({ prefix: "assets/", signed: false });
  expect(() => check("res/2F.xml")).toThrow();
  expect(() => check("assets/OPENMAPX-BUILD.json")).toThrow();
});
