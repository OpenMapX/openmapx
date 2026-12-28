import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { fixture } from "./product-release.fixtures";
import { candidateHash, planProductRelease, readinessChecks } from "./product-release-plan.mjs";

vi.setConfig({ testTimeout: 60_000 });
type ExternalCall = { command: string; args: string[] };
type SyntheticRelease = {
  id: number;
  html_url: string;
  tag_name: string;
  target_commitish: string;
  name: string;
  body: string;
  draft: boolean;
  prerelease: boolean;
  make_latest?: string;
  immutable?: boolean;
  assets: Record<string, string>;
};
type SyntheticState = {
  input: ReturnType<typeof fixture>;
  latestAttempt: number;
  release: SyntheticRelease | null;
  extraReleases?: SyntheticRelease[];
  registry: Record<string, string>;
  manifests: Record<string, unknown>;
  calls: ExternalCall[];
  published: number;
  authError?: number;
  extraReviewer?: boolean;
  tag?: string;
  tags?: Record<string, string>;
  parityMismatch?: boolean;
  previewFailure?: boolean;
  mutation?: { point: string; field: string };
};
function releaseOf(state: SyntheticState) {
  if (!state.release) throw new Error("Synthetic release has not been staged");
  return state.release;
}
const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
/** The release's launcher asset names the release's cli image and is covered by SHA256SUMS. */
function expectLauncherAsset(release: SyntheticRelease, cliImage: string) {
  const launcher = release.assets.openmapx;
  expect(launcher).toBeDefined();
  expect(launcher?.startsWith("#!/bin/sh\n")).toBe(true);
  expect(launcher).toContain(`\nBOOTSTRAP_IMAGE='${cliImage}'\n`);
  expect(release.assets.SHA256SUMS?.split("\n")).toContain(`${sha256(launcher ?? "")}  openmapx`);
}
/** The release workflow ran the image's own CLI as the launcher runs it. */
function expectLauncherPrintRun(calls: ExternalCall[], cliImage: string) {
  expect(calls).toContainEqual({
    command: "docker",
    args: [
      "run",
      "--rm",
      "--pull",
      "never",
      "--network",
      "none",
      "--read-only",
      "--entrypoint",
      "/sbin/tini",
      cliImage,
      "--",
      "node",
      "/app/packages/cli/dist/cli.mjs",
      "launcher",
      "print",
      "--image",
      cliImage,
    ],
  });
}
type ReleaseSnapshot = { approved: Record<string, unknown>; state: string };
let staged: ReleaseSnapshot | undefined;
let publishedBeforePreview: ReleaseSnapshot | undefined;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function setup() {
  const root = mkdtempSync(join(tmpdir(), "openmapx-release-io-fixture-"));
  roots.push(root);
  mkdirSync(join(root, "bin"));
  for (const command of ["gh", "docker", "trivy"]) {
    const path = join(root, "bin", command);
    copyFileSync(resolve(import.meta.dirname, "fixtures/product-release-command.mjs"), path);
    chmodSync(path, 0o755);
  }
  const input = fixture();
  const statePath = join(root, "state.json");
  const initial = {
    input,
    latestAttempt: 2,
    release: null,
    registry: {
      [`ghcr.io/openmapx/release-manifest:${input.producerManifest.release}`]:
        input.producerManifestDigest,
    },
    manifests: { [input.producerManifestDigest]: input.producerManifest },
    calls: [],
    published: 0,
  };
  const pristine = JSON.stringify(initial);
  writeFileSync(statePath, pristine);
  const read = (): SyntheticState => JSON.parse(readFileSync(statePath, "utf8"));
  const update = (fn: (state: SyntheticState) => void) => {
    const state = read();
    fn(state);
    writeFileSync(statePath, JSON.stringify(state));
  };
  const probe = resolve(import.meta.dirname, "fixtures/product-release-probe.mjs");
  const invoke = (operation: string, inputs: Record<string, unknown> = {}) =>
    JSON.parse(
      execFileSync(process.execPath, [probe], {
        input: JSON.stringify({ operation, inputs }),
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          PATH: `${join(root, "bin")}:${process.env.PATH}`,
          SYNTHETIC_STATE: statePath,
          GITHUB_REPOSITORY: input.repository,
          GITHUB_REF: "refs/heads/main",
        },
      }),
    );
  const candidate = planProductRelease(input);
  const prepare = () => invoke("prepare", { sourceRunId: 123 });
  const inspect = () =>
    invoke("inspect", {
      version: candidate.version,
      expectedCandidateHash: candidateHash(candidate),
    });
  const stageAfresh = () => {
    prepare();
    update((state) => {
      releaseOf(state).assets["readiness.json"] = JSON.stringify({
        schemaVersion: 2,
        upgrades: [],
        candidateHash: candidateHash(candidate),
        candidateManifestDigest: `sha256:${"e".repeat(64)}`,
        environment: "synthetic",
        platform: "linux/amd64",
        testedAt: "2026-10-18T10:00:00Z",
        checks: Object.fromEntries(
          readinessChecks.map((name: string) => [
            name,
            { passed: true, evidence: `https://example.invalid/${name}` },
          ]),
        ),
        limitations: ["synthetic"],
        immutableReleases: {
          enabled: true,
          repository: input.repository,
          candidateHash: candidateHash(candidate),
          checkedBy: "synthetic-owner",
          checkedAt: "2026-10-18T10:00:00Z",
          evidence: "https://example.invalid/settings",
        },
      });
    });
    return inspect();
  };
  /**
   * The staged draft with its readiness evidence, as most cases begin. Staging
   * runs over fifty child processes, so an untouched fixture takes the state the
   * first one ended in. The state file is all that staging leaves behind.
   */
  const stage = () => {
    if (readFileSync(statePath, "utf8") !== pristine) return stageAfresh();
    if (!staged) {
      const approved = stageAfresh();
      staged = { approved, state: readFileSync(statePath, "utf8") };
    }
    writeFileSync(statePath, staged.state);
    return structuredClone(staged.approved);
  };
  const publish = (approved: Record<string, unknown>) =>
    invoke("publish", { ...approved, expectedCandidateHash: candidateHash(candidate) });
  // All alias retries start at the same outage. Replay publication once,
  // then restore the serialized state into each case's own directory.
  const resumeAfterOutage = () => {
    if (!publishedBeforePreview) {
      const approved = stage();
      update((state) => {
        state.previewFailure = true;
      });
      expect(() => publish(approved)).toThrow();
      expect(read().published).toBe(1);
      publishedBeforePreview = { approved, state: readFileSync(statePath, "utf8") };
    }
    writeFileSync(statePath, publishedBeforePreview.state);
    return structuredClone(publishedBeforePreview.approved);
  };
  return { read, update, invoke, prepare, inspect, stage, publish, resumeAfterOutage, candidate };
}
it("rejects a second eligible approver alongside the owner", () => {
  const t = setup();
  t.update((state) => {
    state.extraReviewer = true;
  });
  expect(t.inspect).toThrow("named-release environment protection");
});

it("creates, uploads, discovers and retries a tagless draft by exact release ID", () => {
  const t = setup();
  const result = t.prepare();
  expect(result.draftId).toBe(42);
  expect(t.read().tag).toBeUndefined();
  expect(releaseOf(t.read()).assets["candidate.json"]).toBeTruthy();
  const cliImage = t.candidate.manifest.images["cli"];
  expectLauncherAsset(releaseOf(t.read()), cliImage);
  expectLauncherPrintRun(t.read().calls, cliImage);
  expect(t.prepare()).toEqual(result);
  expect(
    t
      .read()
      .calls.filter(
        (call: ExternalCall) => call.args.includes("POST") && call.args[1]?.endsWith("/releases"),
      ),
  ).toHaveLength(1);
});
it.each([403, 404])("does not reinterpret HTTP %s as an absent draft", (authError) => {
  const t = setup();
  t.update((s) => {
    s.authError = authError;
  });
  expect(() => t.prepare()).toThrow();
  expect(t.read().release).toBeNull();
  expect(t.read().calls.some((c: ExternalCall) => c.args.includes("POST"))).toBe(false);
});
it("pins producer attempt and frozen receipt after a newer attempt fails", () => {
  const t = setup();
  const approved = t.stage();
  t.update((s) => {
    s.latestAttempt = 3;
    delete s.registry[`ghcr.io/openmapx/release-manifest:${s.input.producerManifest.release}`];
  });
  expect(t.inspect().approvalHash).toBe(approved.approvalHash);
  expect(t.publish(approved).published).toBe(true);
  expect(t.read().calls.some((c: ExternalCall) => c.args[1]?.includes("attempts/2/jobs"))).toBe(
    true,
  );
});
// Both checkpoints re-read the same draft. Exercise each mutable field and
// both checkpoints, including a changed asset after tagging.
it.each([
  { point: "scan", field: "body" },
  { point: "tag", field: "name" },
  { point: "tag", field: "readiness.json" },
])("refuses $field mutation during $point before GitHub publication", ({ point, field }) => {
  const t = setup();
  const approved = t.stage();
  t.update((s) => {
    s.mutation = { point, field };
  });
  expect(() => t.publish(approved)).toThrow();
  expect(t.read().published).toBe(0);
  expect(t.read().registry["ghcr.io/openmapx/release-manifest:preview"]).toBeUndefined();
});
it.each([
  { mode: "changed", image: "api" },
  { mode: "deleted", image: "release-manifest" },
])("does not repair a $mode published $image alias on retry", ({ mode, image }) => {
  const t = setup();
  const approved = t.resumeAfterOutage();
  t.update((s) => {
    s.previewFailure = false;
    const ref = `ghcr.io/openmapx/${image}:2027.1.0-beta.1`;
    if (mode === "deleted") delete s.registry[ref];
    else s.registry[ref] = `sha256:${"f".repeat(64)}`;
  });
  expect(() => t.publish(approved)).toThrow();
  expect(t.read().registry["ghcr.io/openmapx/release-manifest:preview"]).toBeUndefined();
});
it("hands mismatched workflow mutations to existing owner authority and resumes verification", () => {
  const t = setup();
  t.update((s) => {
    s.parityMismatch = true;
  });
  const prepare = t.prepare();
  expect(prepare.status).toBe("owner-action-required");
  expect(t.read().release).toBeNull();
  expect(prepare.handoff.request.body.target_commitish).toBe(t.candidate.sourceRevision);
  t.update((s) => {
    const b = prepare.handoff.request.body;
    s.release = {
      id: 42,
      html_url: "https://example.invalid/draft/42",
      tag_name: b.tag_name,
      target_commitish: b.target_commitish,
      name: b.name,
      body: b.body,
      draft: true,
      prerelease: true,
      assets: {},
    };
  });
  const approved = t.stage();
  const publish = t.publish(approved);
  expect(publish.status).toBe("owner-action-required");
  expect(publish.handoff.approvalHash).toBe(approved.approvalHash);
  expect(publish.handoff.request.path).toBe("repos/OpenMapX/openmapx/releases/42");
  expect(t.read().published).toBe(0);
  expect(t.read().registry["ghcr.io/openmapx/release-manifest:preview"]).toBeUndefined();
  t.update((s) => {
    releaseOf(s).draft = false;
    releaseOf(s).immutable = true;
    s.tag = releaseOf(s).target_commitish;
    s.published++;
  });
  expect(t.publish(approved).previewAdvanced).toBe(true);
  expect(t.read().calls.some((c: ExternalCall) => c.args.includes("PATCH"))).toBe(false);
});

it("does not create a Git tag during read-only discovery", () => {
  const t = setup();
  const target = { version: "v2027.1.0-beta.1", revision: "a".repeat(40) };
  expect(t.invoke("verify-tag-target", { ...target, mode: "check" })).toBe(true);
  expect(t.read().tag).toBeUndefined();
  expect(() => t.invoke("verify-tag-target", { ...target, mode: "require" })).toThrow();
  t.invoke("verify-tag-target", { ...target, mode: "create" });
  expect(t.read().tag).toBe("a".repeat(40));
});

it("promotes a published prerelease to stable with prerelease=false, make_latest=true and verified attestations", () => {
  const t = setup();
  const approved = t.stage();
  expect(t.publish(approved).published).toBe(true);
  const promoted = t.invoke("promote", { from: "2027.1.0-beta.1", version: "2027.1.0" });
  expect(promoted.stableAdvanced).toBe(true);
  expect(promoted.previewAdvanced).toBe(true);
  const state = t.read();
  const stableRelease = state.extraReleases?.find((item) => item.tag_name === "v2027.1.0");
  expect(stableRelease).toMatchObject({
    draft: false,
    prerelease: false,
    make_latest: "true",
    immutable: true,
    target_commitish: t.candidate.sourceRevision,
  });
  if (!stableRelease) throw new Error("No stable release was created");
  expectLauncherAsset(stableRelease, t.candidate.manifest.images["cli"]);
  expect(state.registry["ghcr.io/openmapx/release-manifest:2027.1.0"]).toBe(
    promoted.manifestDigest,
  );
  expect(state.registry["ghcr.io/openmapx/release-manifest:stable"]).toBe(promoted.manifestDigest);
  expect(state.registry["ghcr.io/openmapx/release-manifest:preview"]).toBe(promoted.manifestDigest);
  expect(state.registry["ghcr.io/openmapx/api:2027.1.0"]).toBe(
    t.candidate.manifest.images.api.split("@")[1],
  );
  expect(
    state.calls.some(
      (call) =>
        call.command === "gh" &&
        call.args[0] === "release" &&
        call.args[1] === "verify" &&
        call.args[2] === "v2027.1.0",
    ),
  ).toBe(true);
  expect(
    state.calls.some(
      (call) =>
        call.command === "gh" &&
        call.args[0] === "release" &&
        call.args[1] === "verify-asset" &&
        call.args[2] === "v2027.1.0",
    ),
  ).toBe(true);
});

it("reads the producer's SQL from its exact SHA before staging", () => {
  const t = setup();
  t.update((state) => {
    state.input.migrations.sql["0001_database_objects"] += " ";
  });
  expect(() => t.prepare()).toThrow();
  expect(t.read().release).toBeNull();
  expect(
    t
      .read()
      .calls.some((call) =>
        call.args.some((arg) => arg.includes("0001_database_objects.sql?ref=" + "a".repeat(40))),
      ),
  ).toBe(true);
});
