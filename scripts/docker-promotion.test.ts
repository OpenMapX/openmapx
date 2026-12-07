import { spawnSync } from "node:child_process";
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
import { assert, describe, expect, it } from "vitest";

const apps = ["api", "web", "data-manager", "ops-agent", "transitous-runner"];
const prefix = "example.invalid/openmapx";
const sha = "f".repeat(40);
const releaseId = `${sha}-1-2`;
const digests = Object.fromEntries(
  apps.map((app, i) => [app, `sha256:${String(i + 1).repeat(64)}`]),
);
const awaitDigestScript = resolve(import.meta.dirname, "ci/await-registry-digest.sh");
const workflow = readFileSync(
  resolve(import.meta.dirname, "../.github/workflows/docker.yml"),
  "utf8",
);
// Execute every promotion run block in workflow order, with only Docker replaced.
const scripts = [
  ...workflow
    .slice(workflow.indexOf("  promote:\n"))
    .matchAll(/^ {8}run: \|\n((?:^ {10}.*\n|^\n)*)/gm),
].map(([, body]) => {
  assert.isDefined(body, "a promotion run block has no script");
  return body
    .split("\n")
    .map((line) => line.slice(10))
    .join("\n");
});

function promote(
  failMatch = "",
  mismatch = false,
  reusedApps: string[] = [],
  planOverrides: Record<string, unknown> = {},
  journalEntries: unknown[] = [{ idx: 0, tag: "0000_initial", when: 1794754360788 }],
  upgradeFloor: Record<string, unknown> | null = null,
) {
  const temp = mkdtempSync(join(tmpdir(), "openmapx-promotion-"));
  try {
    const bin = join(temp, "bin");
    mkdirSync(bin);
    for (const app of apps) {
      const dir = join(temp, "digests", `docker-digest-${app}-1`);
      mkdirSync(dir, { recursive: true });
      const digest = digests[app];
      if (!digest) throw new Error(`No fixture digest for ${app}`);
      writeFileSync(join(dir, digest.slice(7)), "");
    }
    // The release's migration journal, as the workflow checks it out beside the plan.
    mkdirSync(join(temp, "source/apps/api/src/db/migrations/meta"), { recursive: true });
    writeFileSync(
      join(temp, "source/apps/api/src/db/migrations/meta/_journal.json"),
      JSON.stringify({ entries: journalEntries }),
    );
    // The registry wait script, as the workflow checks it out beside the journal.
    mkdirSync(join(temp, "source/scripts/ci"), { recursive: true });
    copyFileSync(awaitDigestScript, join(temp, "source/scripts/ci/await-registry-digest.sh"));
    writeFileSync(
      join(temp, "source/release-floor.json"),
      JSON.stringify({ version: 1, upgradeFloor }),
    );
    const git = join(bin, "git");
    writeFileSync(
      git,
      `#!/usr/bin/env sh
if [ "$1" = "-C" ] && [ "$2" = "source" ] && [ "$3" = "rev-list" ] && [ "$4" = "--count" ] && [ "$5" = "--first-parent" ] && [ "$6" = "${sha}" ]; then
  echo "4211"
  exit 0
fi
exit 1
`,
    );
    chmodSync(git, 0o755);
    mkdirSync(join(temp, "release-plan"));
    writeFileSync(
      join(temp, "release-plan/release-plan.json"),
      JSON.stringify({
        version: 1,
        release: releaseId,
        sourceRevision: sha,
        images: apps.map((app) => ({
          app,
          rebuild: !reusedApps.includes(app),
          digest: reusedApps.includes(app) ? digests[app] : "",
        })),
        buildMetadata: {
          version: 1,
          images: Object.fromEntries(
            apps.map((app) => [
              app,
              {
                inputHash: "a".repeat(64),
                sourceRevision: reusedApps.includes(app) ? "b".repeat(40) : sha,
                builtAt: reusedApps.includes(app)
                  ? "2026-09-10T12:00:00.000Z"
                  : "2026-09-12T12:00:00.000Z",
                coldRefreshedAt: "2026-09-09T12:00:00.000Z",
              },
            ]),
          ),
        },
        ...planOverrides,
      }),
    );
    const docker = join(bin, "docker");
    writeFileSync(
      docker,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync("calls.jsonl", JSON.stringify(args) + "\\n");
if (process.env.FAIL_MATCH && args.join(" ").includes(process.env.FAIL_MATCH)) process.exit(1);
if (args[2] === "inspect" && args.includes("--format")) {
  const ref = args.find(arg => arg.startsWith("example.invalid/"));
  const app = ref.split("/").pop().split(":")[0];
  console.log(process.env.MISMATCH === "true" ? "sha256:" + "0".repeat(64) : JSON.parse(process.env.DIGESTS)[app]);
}
`,
    );
    chmodSync(docker, 0o755);
    let status: number | null = 0;
    let stderr = "";
    for (const script of scripts) {
      const result = spawnSync("bash", ["-euo", "pipefail", "-c", script], {
        cwd: temp,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_RUN_ID: "1",
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_REPOSITORY: "OpenMapX/openmapx",
          GITHUB_EVENT_NAME: "push",
          IMAGE_PREFIX: prefix,
          RELEASE_MANIFEST_IMAGE: `${prefix}/release-manifest`,
          RELEASE_SHA: sha,
          RELEASE_ID: releaseId,
          AWAIT_REGISTRY_DIGEST_DELAY_SECONDS: "0",
          FAIL_MATCH: failMatch,
          MISMATCH: String(mismatch),
          DIGESTS: JSON.stringify({ ...digests, "release-manifest": `sha256:${"8".repeat(64)}` }),
        },
      });
      status = result.status;
      stderr += result.stderr;
      if (status !== 0) break;
    }
    const calls = readFileSync(join(temp, "calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const manifestPath = join(temp, "release-manifest/release-manifest.json");
    const manifest = status === 0 ? JSON.parse(readFileSync(manifestPath, "utf8")) : null;
    return { calls, status, stderr, manifest };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const destinations = (args: string[]) =>
  args.flatMap((arg, index) => {
    if (arg !== "--tag") return [];
    const tag = args[index + 1];
    assert.isDefined(tag, `--tag has no value in ${args.join(" ")}`);
    return [tag];
  });
const destination = (args: string[]) =>
  args.includes("--tag") ? args[args.indexOf("--tag") + 1] : undefined;

describe("aggregate Docker promotion", () => {
  it("publishes a complete mixed release while retaining reused image provenance", () => {
    const { manifest, status, stderr } = promote("", false, ["api", "web"]);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(manifest.images.api).toBe(`${prefix}/api@${digests.api}`);
    expect(manifest.buildMetadata.images.api.sourceRevision).toBe("b".repeat(40));
    expect(manifest.buildMetadata.images.api.builtAt).toBe("2026-09-10T12:00:00.000Z");
    expect(manifest.buildMetadata.images.api.coldRefreshedAt).toBe("2026-09-09T12:00:00.000Z");
    expect(manifest.buildMetadata.images["ops-agent"].sourceRevision).toBe(sha);
    expect(manifest.buildMetadata.images["ops-agent"].coldRefreshedAt).toBe(
      "2026-09-09T12:00:00.000Z",
    );
    expect(Object.keys(manifest.images)).toEqual(apps);
    expect(manifest.databaseMigrationHead).toEqual({ tag: "0000_initial", when: 1794754360788 });
    expect(manifest.sourceSequence).toBe(4211);
    expect(manifest.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(manifest.upgradeFloor).toBeUndefined();
    expect(manifest.producer).toEqual({
      repository: "OpenMapX/openmapx",
      workflowPath: ".github/workflows/ci.yml",
      sourceRevision: sha,
      runId: 1,
      runAttempt: 2,
      event: "push",
    });
  });
  it.each([
    { sourceRevision: "0".repeat(40) },
    { images: [{ app: "api", rebuild: false, digest: `sha256:${"0".repeat(64)}` }] },
  ])("refuses publication when the plan or a reused digest disagrees", (override) => {
    const { status, calls } = promote("", false, ["api"], override);
    expect(status).toBe(1);
    expect(calls.flatMap(destinations).some((tag) => tag.endsWith(":main"))).toBe(false);
    expect(calls.flatMap(destinations)).not.toContain(`${prefix}/release-manifest:${releaseId}`);
  });
  it("publishes only application images despite unrelated plan metadata", () => {
    const legacyDocsImage = `${prefix}/docs@sha256:${"a".repeat(64)}`;
    const { manifest, calls, status } = promote("", false, [], { legacyDocsImage });
    expect(status).toBe(0);
    expect(Object.keys(manifest.images)).toEqual(apps);
    expect(calls.flat().some((arg) => arg.includes(`${prefix}/docs`))).toBe(false);
    expect(manifest.buildMetadata.images.docs).toBeUndefined();
  });
  it("tags and verifies every approved digest, then advances the release pointer last", () => {
    const { calls, status, stderr } = promote();
    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(calls.flatMap(destinations)).toEqual([
      ...apps.flatMap((app) => [`${prefix}/${app}:${sha}`, `${prefix}/${app}:${releaseId}`]),
      `${prefix}/release-manifest:${sha}`,
      `${prefix}/release-manifest:${releaseId}`,
      ...apps.map((app) => `${prefix}/${app}:main`),
      `${prefix}/release-manifest:main`,
    ]);
    const pointer = calls.find((args) => destination(args) === `${prefix}/release-manifest:main`);
    expect(pointer?.at(-1)).toBe(`${prefix}/release-manifest@sha256:${"8".repeat(64)}`);
    expect(calls.at(-1)).toContain("--format");
    for (const app of apps) {
      for (const tag of [sha, "main"]) {
        const call = calls.find((args) => destination(args) === `${prefix}/${app}:${tag}`);
        expect(call?.at(-1)).toBe(`${prefix}/${app}@${digests[app]}`);
      }
      expect(
        calls.some(
          (args) =>
            args[2] === "inspect" &&
            args.includes(`${prefix}/${app}:main`) &&
            args.includes("--format"),
        ),
      ).toBe(true);
    }
  });

  it.each([
    `--tag ${prefix}/ops-agent:${sha}`,
    `--tag ${prefix}/release-manifest:${sha}`,
    `--tag ${prefix}/ops-agent:main`,
    `inspect ${prefix}/ops-agent:main`,
  ])("does not switch the release pointer after failure at %s", (failMatch) => {
    const { calls, status } = promote(failMatch);
    expect(status).toBe(1);
    expect(calls.map(destination)).not.toContain(`${prefix}/release-manifest:main`);
    if (!failMatch.endsWith(":main")) {
      expect(calls.some((args) => destination(args)?.endsWith(":main"))).toBe(false);
    }
  });

  it.each([[[]], [[{ idx: 0, tag: "latest", when: 1 }]], [[{ idx: 0, tag: "0000_initial" }]]])(
    "refuses a release whose migration journal has no valid newest entry (%j)",
    (entries) => {
      const { status, stderr } = promote("", false, [], {}, entries);
      expect(status).not.toBe(0);
      expect(stderr).toContain("The migration journal has no valid newest entry");
    },
  );

  it("copies a non-null upgradeFloor from release-floor.json into the manifest", () => {
    const floor = {
      sourceSequence: 4000,
      release: "v1.0.0",
      reason: "Migration baseline squashed",
    };
    const { manifest, status, stderr } = promote(
      "",
      false,
      [],
      {},
      [{ idx: 0, tag: "0000_initial", when: 1794754360788 }],
      floor,
    );
    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(manifest.upgradeFloor).toEqual(floor);
  });

  it("rejects a main tag that does not resolve to the approved digest", () => {
    const { calls, status, stderr } = promote("", true);
    expect(status).toBe(1);
    expect(stderr).toMatch(/digest/i);
    expect(calls.map(destination)).not.toContain(`${prefix}/release-manifest:main`);
  });
});
