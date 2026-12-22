import { describe, expect, it } from "vitest";
import {
  parseReleaseManifest,
  releaseExtensionProtocols,
  releaseManifestDigest,
} from "../packages/core/src/services/release-manifest";
import { releaseRelation } from "../packages/core/src/services/release-order";
import { fixture } from "./product-release.fixtures";
import {
  inspectPublication,
  prepareProductRelease,
  promoteProductRelease,
  publishProductRelease,
} from "./product-release.mjs";
import {
  candidateHash,
  canonicalCandidate,
  planProductRelease,
  readinessChecks,
  sha256,
} from "./product-release-plan.mjs";

/** What `launcher print --image <image>` of the release's cli image writes. */
const launcherFor = (image: string) => `#!/bin/sh\nBOOTSTRAP_IMAGE='${image}'\n`;

type Draft = {
  id?: number;
  version: string;
  target: string;
  name?: string;
  body?: string;
  draft: boolean;
  prerelease: boolean;
  immutable?: boolean;
  assets: Record<string, string>;
};
const readiness = (candidate: ReturnType<typeof planProductRelease>, digest: string) => ({
  schemaVersion: 2,
  upgrades: [],
  candidateHash: candidateHash(candidate),
  candidateManifestDigest: digest,
  environment: "synthetic fixture only",
  platform: "linux/amd64",
  testedAt: "2026-10-18T10:00:00Z",
  checks: Object.fromEntries(
    readinessChecks.map((name: string) => [
      name,
      { passed: true, evidence: `https://example.invalid/synthetic/${name}` },
    ]),
  ),
  limitations: ["Synthetic; no runtime acceptance"],
  immutableReleases: {
    enabled: true,
    repository: candidate.repository,
    candidateHash: candidateHash(candidate),
    checkedBy: "synthetic-owner",
    checkedAt: "2026-10-18T10:00:00Z",
    evidence: "https://example.invalid/synthetic/settings",
  },
});
function setup(upgradeOrigins: string[] = []) {
  const input = fixture();
  if (upgradeOrigins.length) {
    input.published.push(planProductRelease(input).manifest);
    input.configuration.version = "2027.2.0-beta.4";
    input.configuration.notesPath = "docs/docs/releases/2027.2.0-beta.4.md";
  }
  input.configuration.upgradeOrigins = upgradeOrigins;
  const candidate = planProductRelease(input);
  const digest = `sha256:${"e".repeat(64)}`;
  const state: {
    draft: Draft;
    preview: { version: string; digest: string } | null;
    tags: Map<string, string>;
    fail: string;
    scans: number;
    published: number;
  } = {
    draft: { version: "", target: "", draft: true, prerelease: true, assets: {} },
    preview: null,
    tags: new Map(),
    fail: "",
    scans: 0,
    published: 0,
  };
  const fail = (point: string) => {
    if (state.fail === point) throw new Error(`interrupted ${point}`);
  };
  const ports = {
    async verifyEnvironment() {
      fail("environment");
    },
    async launcher(image: string) {
      return launcherFor(image);
    },
    repository: input.repository,
    ref: "refs/heads/main",
    async producer() {
      return input;
    },
    async packageManifest(manifest: unknown) {
      expect(manifest).toEqual(candidate.manifest);
      return digest;
    },
    async extractManifest(actual: string) {
      expect(actual).toBe(digest);
      return candidate.manifest;
    },
    async draft() {
      return state.draft.version ? structuredClone(state.draft) : null;
    },
    async writeDraft(value: Draft) {
      fail("draft");
      state.draft = {
        ...structuredClone(value),
        id: 42,
        name: value.version,
        body: value.assets["notes.md"],
      };
      return state.draft;
    },
    async scan() {
      fail("scan");
      state.scans++;
    },
    async mutationAuthority() {
      return { automated: true };
    },
    async requireAlias(reference: string, value: string) {
      if (state.tags.get(reference) !== value) throw new Error("Published alias changed");
    },
    async tag(reference: string, value: string) {
      fail(reference);
      const previous = state.tags.get(reference);
      if (previous && previous !== value) throw new Error("conflict");
      state.tags.set(reference, value);
    },
    async preview() {
      return state.preview;
    },
    async advancePreview(value: { version: string; digest: string }) {
      fail("preview");
      state.preview = structuredClone(value);
    },
    async publish() {
      fail("publish");
      state.draft.draft = false;
      state.draft.immutable = true;
      state.published++;
    },
    async verifyPublished() {
      fail("attestation");
      expect(state.draft.immutable).toBe(true);
    },
    async verifyTagTarget() {
      fail("tag-target");
    },
  };
  const stage = async () => {
    await prepareProductRelease({ sourceRunId: 123 }, ports);
    state.draft.assets["readiness.json"] = JSON.stringify(readiness(candidate, digest));
    return inspectPublication(
      { version: candidate.version, expectedCandidateHash: candidateHash(candidate) },
      ports,
    );
  };
  return { candidate, digest, state, ports, stage };
}
describe("publication state machine (synthetic registries only)", () => {
  it("stages durable assets without moving discovery or final tags", async () => {
    const t = setup();
    await t.stage();
    expect(t.state.preview).toBeNull();
    expect(t.state.tags.size).toBe(0);
    expect(t.state.draft.assets.SHA256SUMS).toContain("candidate.json");
    expect(t.state.draft.target).toBe(t.candidate.sourceRevision);
  });
  it("attaches the launcher of the release's cli image, covered by SHA256SUMS", async () => {
    const t = setup();
    await t.stage();
    const launcher = launcherFor(t.candidate.manifest.images["cli"]);
    expect(t.state.draft.assets.openmapx).toBe(launcher);
    expect(t.state.draft.assets.SHA256SUMS).toContain(`${sha256(launcher)}  openmapx\n`);
  });
  it("describes a clean installation through the launcher, without a checkout", async () => {
    const t = setup();
    await t.stage();
    const install = t.state.draft.assets["INSTALL.md"];
    expect(install).toContain("openmapx launcher asset");
    expect(install).toContain("SHA256SUMS");
    expect(install).toContain("sudo install -d -o <account> -g <group> <instance directory>");
    expect(install).toContain("needs access to the Docker socket");
    expect(install).toContain("sudo openmapx init <instance directory>");
    expect(install).toContain("https://docs.openmapx.org/install/getting-started");
    expect(install).toContain("OPENMAPX_RELEASE=v2027.1.0-beta.1");
    expect(install).toContain("OPENMAPX_RELEASE=" + t.digest);
    expect(install).not.toMatch(/upgrade|update check|update apply|not published/i);
    expect(install).toContain("fill in POSTGRES_PASSWORD and BETTER_AUTH_SECRET");
    expect(install).not.toMatch(/Check out|pnpm openmapx/);
  });
  it("selects the exact target before checking a declared upgrade", async () => {
    const t = setup(["2027.1.0-beta.1"]);
    await prepareProductRelease({ sourceRunId: 123 }, t.ports);
    const text = t.state.draft.assets["INSTALL.md"];
    expect(text).toMatch(
      /Upgrade from 2027.1.0-beta.1[\s\S]*OPENMAPX_RELEASE=v2027.2.0-beta.4[\s\S]*openmapx update check[\s\S]*openmapx update apply --release-id CHECKED_ID --digest MANIFEST_SHA256/,
    );
  });
  it("refuses a staged launcher that differs from what the image prints now", async () => {
    const t = setup();
    await prepareProductRelease({ sourceRunId: 123 }, t.ports);
    t.ports.launcher = async (image: string) => `${launcherFor(image)}# changed\n`;
    await expect(prepareProductRelease({ sourceRunId: 123 }, t.ports)).rejects.toThrow(
      /Conflicting draft asset/,
    );
  });
  it("refuses a launcher that does not name the release's cli image", async () => {
    const t = setup();
    t.ports.launcher = async () => launcherFor(`ghcr.io/openmapx/cli@sha256:${"0".repeat(64)}`);
    await expect(prepareProductRelease({ sourceRunId: 123 }, t.ports)).rejects.toThrow(
      /printed no launcher/,
    );
    expect(t.state.draft.version).toBe("");
  });
  it("publishes exact content then advances preview and retries without changing assets", async () => {
    const t = setup();
    const approved = await t.stage();
    await publishProductRelease(
      { ...approved, expectedCandidateHash: candidateHash(t.candidate) },
      t.ports,
    );
    const assets = structuredClone(t.state.draft.assets);
    expect(t.state.preview).toEqual({ version: t.candidate.version, digest: t.digest });
    await publishProductRelease(
      { ...approved, expectedCandidateHash: candidateHash(t.candidate) },
      t.ports,
    );
    expect(t.state.draft.assets).toEqual(assets);
    expect(t.state.published).toBe(1);
  });
  it.each([
    "environment",
    "scan",
    "tag-target",
    "ghcr.io/openmapx/cli:2027.1.0-beta.1",
    "publish",
    "attestation",
    "preview",
  ])("keeps preview unchanged on interrupted %s and resumes identically", async (point) => {
    const t = setup();
    const approved = await t.stage();
    t.state.fail = point;
    await expect(
      publishProductRelease(
        { ...approved, expectedCandidateHash: candidateHash(t.candidate) },
        t.ports,
      ),
    ).rejects.toThrow();
    expect(t.state.preview).toBeNull();
    t.state.fail = "";
    await publishProductRelease(
      { ...approved, expectedCandidateHash: candidateHash(t.candidate) },
      t.ports,
    );
    expect(t.state.preview?.digest).toBe(t.digest);
  });
  it("does not downgrade a newer preview during an older retry", async () => {
    const t = setup();
    const approved = await t.stage();
    t.state.preview = { version: "v2027.1.0-beta.2", digest: `sha256:${"f".repeat(64)}` };
    await publishProductRelease(
      { ...approved, expectedCandidateHash: candidateHash(t.candidate) },
      t.ports,
    );
    expect(t.state.preview.version).toBe("v2027.1.0-beta.2");
  });
  it.each([
    "candidate.json",
    "release-manifest.json",
    "readiness.json",
    "INSTALL.md",
    "notes.md",
    "openmapx",
    "SHA256SUMS",
  ])("rejects %s mutation while approval is paused", async (name) => {
    const t = setup();
    const approved = await t.stage();
    t.state.draft.assets[name] += "mutated";
    await expect(
      publishProductRelease(
        { ...approved, expectedCandidateHash: candidateHash(t.candidate) },
        t.ports,
      ),
    ).rejects.toThrow();
    expect(t.state.tags.size).toBe(0);
  });
  it("requires rehearsal evidence and main orchestration", async () => {
    const t = setup();
    await prepareProductRelease({ sourceRunId: 123 }, t.ports);
    await expect(
      inspectPublication(
        { version: t.candidate.version, expectedCandidateHash: candidateHash(t.candidate) },
        t.ports,
      ),
    ).rejects.toThrow();
    t.ports.ref = "refs/heads/feature";
    await expect(t.stage()).rejects.toThrow(/main/);
  });
  it("rejects a conflicting image tag without advancing preview", async () => {
    const t = setup();
    const approved = await t.stage();
    t.state.tags.set("ghcr.io/openmapx/api:2027.1.0-beta.1", `sha256:${"f".repeat(64)}`);
    await expect(
      publishProductRelease(
        { ...approved, expectedCandidateHash: candidateHash(t.candidate) },
        t.ports,
      ),
    ).rejects.toThrow(/conflict/);
    expect(t.state.preview).toBeNull();
  });
});

it.each([
  "settings-disabled",
  "wrong-upgrade-origin",
  "bad-date",
  "missing-check",
  "missing-artifact",
])("blocks incomplete readiness or artifact identity: %s", async (problem) => {
  const t = setup();
  await t.stage();
  const staged = t.state.draft.assets["readiness.json"];
  if (staged === undefined) throw new Error("No readiness asset was staged");
  const readiness = JSON.parse(staged);
  if (problem === "settings-disabled") readiness.immutableReleases.enabled = false;
  if (problem === "wrong-upgrade-origin") readiness.upgradeOrigin = "invented-stable";
  if (problem === "bad-date") readiness.testedAt = "2026";
  if (problem === "missing-check") delete readiness.checks.serviceHealth;
  if (problem === "missing-artifact")
    t.ports.extractManifest = async () => {
      throw new Error("synthetic missing artifact");
    };
  t.state.draft.assets["readiness.json"] = JSON.stringify(readiness);
  await expect(
    inspectPublication(
      { version: t.candidate.version, expectedCandidateHash: candidateHash(t.candidate) },
      t.ports,
    ),
  ).rejects.toThrow();
  expect(t.state.tags.size).toBe(0);
  expect(t.state.preview).toBeNull();
});

it("provides exact evidence links before publishing approval", async () => {
  const t = setup();
  const review = await t.stage();
  expect(review.readiness.checks.cleanInstall.evidence).toBe(
    "https://example.invalid/synthetic/cleanInstall",
  );
  expect(review.assets["readiness.json"]).toBe(sha256(t.state.draft.assets["readiness.json"]));
  expect(Object.keys(t.state.draft.assets)).not.toContain("docker-compose.release.yml");
});

it("reconciles a lost registry acknowledgement after the final preview write", async () => {
  const t = setup();
  const approved = await t.stage();
  const advance = t.ports.advancePreview;
  t.ports.advancePreview = async (selection) => {
    await advance(selection);
    throw new Error("synthetic lost acknowledgement after commit");
  };
  await expect(
    publishProductRelease(
      { ...approved, expectedCandidateHash: candidateHash(t.candidate) },
      t.ports,
    ),
  ).rejects.toThrow(/lost acknowledgement/);
  expect(t.state.preview).toEqual({ version: t.candidate.version, digest: t.digest });
  expect(t.state.published).toBe(1);
  t.ports.advancePreview = advance;
  await expect(
    publishProductRelease(
      { ...approved, expectedCandidateHash: candidateHash(t.candidate) },
      t.ports,
    ),
  ).resolves.toEqual({ published: true, previewAdvanced: false });
  expect(t.state.published).toBe(1);
});

it("requires every published version alias without repairing missing or changed bytes", async () => {
  for (const image of [
    "api",
    "web",
    "data-manager",
    "cli",
    "transitous-runner",
    "release-manifest",
  ]) {
    for (const mutation of ["missing", "changed"]) {
      const t = setup();
      const approved = await t.stage();
      t.state.fail = "preview";
      await expect(
        publishProductRelease(
          { ...approved, expectedCandidateHash: candidateHash(t.candidate) },
          t.ports,
        ),
      ).rejects.toThrow();
      expect(t.state.published).toBe(1);
      t.state.fail = "";
      const reference = `ghcr.io/openmapx/${image}:${t.candidate.manifest.product.version}`;
      if (mutation === "missing") t.state.tags.delete(reference);
      else t.state.tags.set(reference, `sha256:${"f".repeat(64)}`);
      await expect(
        publishProductRelease(
          { ...approved, expectedCandidateHash: candidateHash(t.candidate) },
          t.ports,
        ),
      ).rejects.toThrow("Published alias changed");
      expect(t.state.preview).toBeNull();
      expect(t.state.tags.get(reference)).toBe(
        mutation === "missing" ? undefined : `sha256:${"f".repeat(64)}`,
      );
    }
  }
});

describe("prerelease promotion to stable", () => {
  function promotionSetup() {
    const input = fixture();
    input.configuration.version = "1.4.0-rc.2";
    input.configuration.notesPath = "docs/docs/releases/1.4.0-rc.2.md";
    input.configuration.impacts = ["security"];
    input.producerManifest.upgradeFloor = {
      sourceSequence: 4000,
      release: "v1.3.0",
      reason: "Requires the 1.3.0 migration baseline.",
    };
    const candidate = planProductRelease(input);
    const sourceDigest = `sha256:${"a".repeat(64)}`;
    const releases = new Map<string, Draft>();
    const manifests = new Map<string, Record<string, unknown>>();
    const tags = new Map<string, string>();
    const aliases: Record<"stable" | "preview", { version: string; digest: string } | null> = {
      stable: null,
      preview: { version: "v1.4.0-rc.2", digest: sourceDigest },
    };
    const publishedOptions: Array<{ prerelease?: boolean; makeLatest?: string }> = [];
    let nextId = 100;

    manifests.set(sourceDigest, structuredClone(candidate.manifest));
    tags.set("ghcr.io/openmapx/release-manifest:1.4.0-rc.2", sourceDigest);
    releases.set("v1.4.0-rc.2", {
      id: 50,
      version: "v1.4.0-rc.2",
      target: candidate.sourceRevision,
      name: "v1.4.0-rc.2",
      body: input.notes,
      draft: false,
      prerelease: true,
      immutable: true,
      assets: {
        "candidate.json": JSON.stringify({
          candidate,
          candidateHash: candidateHash(candidate),
          candidateManifestDigest: sourceDigest,
        }),
        "readiness.json": JSON.stringify(readiness(candidate, sourceDigest)),
        "release-manifest.json": `${canonicalCandidate(candidate.manifest)}\n`,
        "notes.md": input.notes,
      },
    });

    const ports = {
      repository: input.repository,
      ref: "refs/heads/main",
      async verifyEnvironment() {},
      launcherImages: [] as string[],
      async launcher(image: string) {
        this.launcherImages.push(image);
        return launcherFor(image);
      },
      async publishedHistory() {
        return [candidate.manifest];
      },
      async resolveManifestDigest(tag: string) {
        return tags.get(`ghcr.io/openmapx/release-manifest:${tag}`) ?? null;
      },
      async extractManifest(digest: string) {
        const found = manifests.get(digest);
        if (!found) throw new Error(`missing manifest ${digest}`);
        return structuredClone(found);
      },
      async packageManifest(manifest: Record<string, unknown>) {
        const digest = `sha256:${sha256(JSON.stringify(manifest))}`;
        manifests.set(digest, structuredClone(manifest));
        return digest;
      },
      async draft(version: string) {
        const found = releases.get(version);
        return found ? structuredClone(found) : null;
      },
      async writeDraft(value: Draft) {
        const id = value.id ?? ++nextId;
        const stored: Draft = {
          ...structuredClone(value),
          id,
          assets: { ...releases.get(value.version)?.assets, ...value.assets },
          name: value.version,
          body: value.assets["notes.md"],
        };
        releases.set(value.version, stored);
        return structuredClone(stored);
      },
      async mutationAuthority() {
        return { automated: true };
      },
      async verifyTagTarget() {},
      async tag(reference: string, digest: string) {
        const previous = tags.get(reference);
        if (previous && previous !== digest) throw new Error(`conflict ${reference}`);
        tags.set(reference, digest);
      },
      async requireAlias(reference: string, digest: string) {
        if (tags.get(reference) !== digest) throw new Error(`missing alias ${reference}`);
      },
      async publish(
        value: Draft,
        _candidate: unknown,
        options?: { prerelease?: boolean; makeLatest?: string },
      ) {
        publishedOptions.push(options ?? {});
        const stored = releases.get(value.version);
        if (!stored) throw new Error("missing draft");
        stored.draft = false;
        stored.prerelease = options?.prerelease ?? true;
        stored.immutable = true;
      },
      async verifyPublished(version: string, _candidate: unknown, expected: Draft) {
        const stored = releases.get(version);
        expect(stored?.draft).toBe(false);
        expect(stored?.immutable).toBe(true);
        expect(stored?.prerelease).toBe(expected.prerelease);
        expect(stored?.assets).toEqual(expected.assets);
      },
      async stable() {
        return aliases.stable ? structuredClone(aliases.stable) : null;
      },
      async advanceStable(value: { version: string; digest: string }) {
        aliases.stable = structuredClone(value);
        tags.set("ghcr.io/openmapx/release-manifest:stable", value.digest);
      },
      async preview() {
        return aliases.preview ? structuredClone(aliases.preview) : null;
      },
      async advancePreview(value: { version: string; digest: string }) {
        aliases.preview = structuredClone(value);
        tags.set("ghcr.io/openmapx/release-manifest:preview", value.digest);
      },
      manifest(tag: string) {
        const digest = tags.get(`ghcr.io/openmapx/release-manifest:${tag}`);
        if (!digest) throw new Error(`missing tag ${tag}`);
        const found = manifests.get(digest);
        if (!found) throw new Error(`missing manifest for ${tag}`);
        return found;
      },
      tags() {
        return [...tags.keys()].map((ref) => ref.replace("ghcr.io/openmapx/", ""));
      },
      setAlias(channel: "stable" | "preview", version: string) {
        aliases[channel] = {
          version: version.startsWith("v") ? version : `v${version}`,
          digest: `sha256:${"f".repeat(64)}`,
        };
      },
    };
    return { ports, releases, publishedOptions };
  }

  const promotion = { from: "1.4.0-rc.2", version: "1.4.0" };

  it("leaves aliases untouched until a draft is staged and resumes an empty owner draft", async () => {
    const { ports, releases } = promotionSetup();
    await expect(
      promoteProductRelease(promotion, {
        ...ports,
        async writeDraft() {
          return { status: "owner-action-required" };
        },
      }),
    ).resolves.toMatchObject({ status: "owner-action-required" });
    expect(ports.tags()).toEqual(["release-manifest:1.4.0-rc.2"]);
    const source = releases.get("v1.4.0-rc.2");
    if (!source) throw new Error("missing source");
    releases.set("v1.4.0", {
      ...source,
      id: 51,
      version: "v1.4.0",
      name: "v1.4.0",
      immutable: false,
      draft: true,
      prerelease: false,
      assets: {},
    });
    await expect(promoteProductRelease(promotion, ports)).resolves.toMatchObject({
      stableAdvanced: true,
    });
    expect(releases.get("v1.4.0")?.id).toBe(51);
  });

  it("recovers an interrupted version alias only for the exact promotion", async () => {
    const { ports, releases } = promotionSetup();
    const first = await promoteProductRelease(promotion, {
      ...ports,
      now: () => "2026-03-01T00:00:00.000Z",
      async publish() {
        throw new Error("interrupted");
      },
    }).catch((error: Error) => error);
    expect(first).toMatchObject({ message: "interrupted" });
    releases.delete("v1.4.0");
    const frozen = ports.manifest("1.4.0");
    frozen.sourceSequence = 0;
    await expect(promoteProductRelease(promotion, ports)).rejects.toThrow(/conflict/i);
    expect(releases.has("v1.4.0")).toBe(false);
    frozen.sourceSequence = 4211;
    await expect(promoteProductRelease(promotion, ports)).resolves.toMatchObject({
      stableAdvanced: true,
    });
    expect(ports.manifest("1.4.0").createdAt).toBe("2026-03-01T00:00:00.000Z");
  });

  it("refuses retained attachments before assigning aliases or publishing", async () => {
    const { ports, releases, publishedOptions } = promotionSetup();
    await expect(
      promoteProductRelease(promotion, {
        ...ports,
        async writeDraft(value: Draft) {
          await ports.writeDraft(value);
          throw new Error("interrupted upload");
        },
      }),
    ).rejects.toThrow("interrupted upload");
    const draft = releases.get("v1.4.0");
    if (!draft) throw new Error("missing draft");
    draft.assets.extra = "unexpected";
    await expect(promoteProductRelease(promotion, ports)).rejects.toThrow("Promotion draft assets");
    expect(ports.tags()).toEqual(["release-manifest:1.4.0-rc.2"]);
    expect(publishedOptions).toEqual([]);
  });

  it.each(["candidate.json", "readiness.json", "release-manifest.json", "notes.md"])(
    "requires immutable %s before running the launcher",
    async (name) => {
      const { ports, releases } = promotionSetup();
      const source = releases.get("v1.4.0-rc.2");
      if (!source) throw new Error("missing source");
      delete source.assets[name];
      await expect(promoteProductRelease(promotion, ports)).rejects.toThrow();
      expect(ports.launcherImages).toEqual([]);
    },
  );

  it.each([
    "candidateHash",
    "candidateManifestDigest",
    "repository",
    "version",
    "sourceRevision",
    "manifest",
    "readiness",
    "notes",
  ])("checks the source %s before running the launcher", async (field) => {
    const { ports, releases } = promotionSetup();
    const source = releases.get("v1.4.0-rc.2");
    if (!source) throw new Error("missing source");
    const envelope = JSON.parse(source.assets["candidate.json"] ?? "");
    const evidence = JSON.parse(source.assets["readiness.json"] ?? "");
    if (field === "readiness") evidence.checks.authentication.passed = false;
    else if (field === "notes") source.assets["notes.md"] = "changed";
    else if (field === "candidateHash" || field === "candidateManifestDigest")
      envelope[field] = "changed";
    else {
      envelope.candidate[field] = "changed";
      envelope.candidateHash = candidateHash(envelope.candidate);
      evidence.candidateHash = evidence.immutableReleases.candidateHash = envelope.candidateHash;
    }
    source.assets["candidate.json"] = JSON.stringify(envelope);
    source.assets["readiness.json"] = JSON.stringify(evidence);
    await expect(promoteProductRelease(promotion, ports)).rejects.toThrow();
    expect(ports.launcherImages).toEqual([]);
  });

  it("promotes a published prerelease without rebuilding", async () => {
    const { ports, releases, publishedOptions } = promotionSetup();
    const result = await promoteProductRelease({ from: "1.4.0-rc.2", version: "1.4.0" }, ports);
    const assets = releases.get("v1.4.0")?.assets;
    expect(assets?.["INSTALL.md"]).toContain("OPENMAPX_RELEASE=v1.4.0`");
    expect(assets?.["INSTALL.md"]).not.toMatch(/rc.2|rehearsal|update check/);
    expect(assets?.SHA256SUMS).toContain(`${sha256(assets?.["INSTALL.md"] ?? "")}  INSTALL.md`);
    const prerelease = ports.manifest("1.4.0-rc.2");
    const promoted = ports.manifest("1.4.0");
    expect(promoted.images).toEqual(prerelease.images);
    expect(promoted).toMatchObject({
      release: "v1.4.0",
      sourceSequence: 4211,
      databaseMigrationHead: prerelease.databaseMigrationHead,
      stateEpoch: prerelease.stateEpoch,
      upgradeFloor: prerelease.upgradeFloor,
      buildMetadata: prerelease.buildMetadata,
      producer: prerelease.producer,
      product: {
        ...(prerelease.product as Record<string, unknown>),
        version: "1.4.0",
        promotedFrom: {
          version: "1.4.0-rc.2",
          manifestSha256: releaseManifestDigest(
            parseReleaseManifest(JSON.stringify(prerelease), "ghcr.io/openmapx"),
          ),
        },
        upgradeHistory: [expect.objectContaining({ version: "1.4.0-rc.2" })],
        impacts: ["security"],
      },
    });
    expect(promoted.createdAt).not.toBe(prerelease.createdAt);
    expect(ports.tags()).toEqual(
      expect.arrayContaining([
        "release-manifest:1.4.0",
        "api:1.4.0",
        "web:1.4.0",
        "data-manager:1.4.0",
        "cli:1.4.0",
        "transitous-runner:1.4.0",
        "release-manifest:stable",
        "release-manifest:preview",
      ]),
    );
    expect(result.stableAdvanced).toBe(true);
    expect(result.previewAdvanced).toBe(true);
    expect(publishedOptions).toEqual([{ prerelease: false, makeLatest: "true" }]);

    const parsedPrerelease = parseReleaseManifest(JSON.stringify(prerelease), "ghcr.io/openmapx");
    const parsedPromoted = parseReleaseManifest(JSON.stringify(promoted), "ghcr.io/openmapx");
    expect(releaseExtensionProtocols(parsedPromoted)).toEqual(
      releaseExtensionProtocols(parsedPrerelease),
    );
    expect(
      releaseRelation(
        {
          manifest: parsedPrerelease,
          manifestDigest: releaseManifestDigest(parsedPrerelease),
        },
        {
          manifest: parsedPromoted,
          manifestDigest: releaseManifestDigest(parsedPromoted),
        },
      ),
    ).toBe("promoted");
  });

  it("a promotion attaches the launcher covered by SHA256SUMS", async () => {
    const { ports, releases } = promotionSetup();
    await promoteProductRelease({ from: "1.4.0-rc.2", version: "1.4.0" }, ports);
    const promoted = releases.get("v1.4.0");
    const image = ports.manifest("1.4.0").images as Record<string, string>;
    const launcher = launcherFor(image["cli"] ?? "");
    expect(ports.launcherImages).toEqual([image["cli"]]);
    expect(Object.keys(promoted?.assets ?? {})).toContain("openmapx");
    expect(promoted?.assets.openmapx).toBe(launcher);
    expect(promoted?.assets.SHA256SUMS).toMatch(/ openmapx$/m);
    expect(promoted?.assets.SHA256SUMS).toContain(`${sha256(launcher)}  openmapx\n`);
  });

  it("never moves stable or preview backwards", async () => {
    const { ports } = promotionSetup();
    ports.setAlias("stable", "1.5.0");
    ports.setAlias("preview", "1.5.0-alpha.1");
    const result = await promoteProductRelease({ from: "1.4.0-rc.2", version: "1.4.0" }, ports);
    expect(result.stableAdvanced).toBe(false);
    expect(result.previewAdvanced).toBe(false);
    expect((await ports.stable())?.version).toBe("v1.5.0");
    expect((await ports.preview())?.version).toBe("v1.5.0-alpha.1");
  });

  it("refuses a from that is not a published prerelease", async () => {
    const { ports } = promotionSetup();
    await expect(promoteProductRelease({ from: "1.4.0", version: "1.4.0" }, ports)).rejects.toThrow(
      "not a published prerelease",
    );
    await expect(
      promoteProductRelease({ from: "1.4.0-rc.9", version: "1.4.0" }, ports),
    ).rejects.toThrow("not a published prerelease");
  });

  it("promotes only to the prerelease's own release version", async () => {
    for (const version of ["2.0.0", "1.3.0", "1.4.1"]) {
      const { ports } = promotionSetup();
      await expect(promoteProductRelease({ from: "1.4.0-rc.2", version }, ports)).rejects.toThrow(
        "Promotion target must be the prerelease's release version",
      );
      expect(ports.tags()).not.toContain(`release-manifest:${version}`);
    }
    const { ports } = promotionSetup();
    await expect(
      promoteProductRelease({ from: "v1.4.0-rc.2", version: "v1.4.0" }, ports),
    ).resolves.toMatchObject({ stableAdvanced: true });
  });
});
