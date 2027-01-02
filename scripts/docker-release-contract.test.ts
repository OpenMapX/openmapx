import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { RELEASE_STATE_EPOCH } from "../packages/core/src/services/release-manifest";
import { dockerIgnoreExcludes } from "./dockerignore";

const root = resolve(import.meta.dirname, "..");

function read(relativePath: string): string {
  return readFileSync(resolve(root, relativePath), "utf8");
}

type WorkflowStep = {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  "continue-on-error"?: boolean;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};
type Workflow = {
  jobs: Record<
    string,
    {
      steps: WorkflowStep[];
      needs?: string[];
      permissions?: Record<string, string>;
      "continue-on-error"?: boolean;
    }
  >;
};
const { load } = createRequire(resolve(root, "packages/transitous-core/package.json"))(
  "js-yaml",
) as { load: (source: string) => Workflow };

function jobOf(workflow: Workflow, name: string) {
  const job = workflow.jobs[name];
  if (!job) throw new Error(`The workflow has no ${name} job`);
  return job;
}

// Execute the actual github-script gate, replacing only the Actions/GitHub APIs.
async function verifyCandidate({
  eventName = "push",
  ref = "refs/heads/main",
  head = "a".repeat(40),
  apiError = false,
} = {}) {
  const workflow = read(".github/workflows/docker.yml");
  const block = workflow.slice(workflow.indexOf("  gate:\n"), workflow.indexOf("  plan:\n"));
  const match = block.match(/^ {10}script: \|\n((?:^ {12}.*\n|^\n)*)/m);
  const body = match?.[1];
  if (body === undefined) throw new Error("Missing trusted-main gate script");
  const script = body
    .split("\n")
    .map((line) => line.slice(12))
    .join("\n");
  const outputs: Record<string, string> = {};
  const failures: string[] = [];
  const notices: string[] = [];
  await runInNewContext(`(async () => {\n${script}\n})()`, {
    context: { eventName, ref, sha: "a".repeat(40), repo: { owner: "OpenMapX", repo: "openmapx" } },
    core: {
      setOutput: (name: string, value: string) => {
        outputs[name] = value;
      },
      setFailed: (message: string) => failures.push(message),
      notice: (message: string) => notices.push(message),
    },
    github: {
      rest: {
        git: {
          getRef: async () => {
            if (apiError) throw new Error("GitHub API unavailable");
            return { data: { object: { sha: head } } };
          },
        },
      },
    },
  });
  return { outputs, failures, notices };
}

describe("trusted-main candidate eligibility", () => {
  it.each(["push", "schedule"])("admits the exact tested main SHA for %s", async (eventName) => {
    expect(await verifyCandidate({ eventName })).toEqual({
      outputs: { eligible: "true", sha: "a".repeat(40) },
      failures: [],
      notices: [],
    });
  });
  it.each(["push", "schedule"])(
    "cleanly skips a superseded %s without exporting a checkout SHA",
    async (eventName) => {
      const result = await verifyCandidate({ eventName, head: "b".repeat(40) });
      expect(result.outputs).toEqual({ eligible: "false" });
      expect(result.failures).toEqual([]);
      expect(result.notices).toHaveLength(1);
      expect(result.notices[0]).toContain("a".repeat(40));
      expect(result.notices[0]).toContain("b".repeat(40));
    },
  );
  it.each([
    { eventName: "pull_request" },
    { eventName: "workflow_dispatch" },
    { ref: "refs/heads/feature" },
    { ref: "refs/tags/main" },
  ])("still fails for an untrusted event or ref: %s", async (input) => {
    const result = await verifyCandidate(input);
    expect(result.outputs).toEqual({ eligible: "false" });
    expect(result.failures).toHaveLength(1);
    expect(result.notices).toEqual([]);
  });
  it("does not disguise an API failure as a superseded candidate", async () => {
    await expect(verifyCandidate({ apiError: true })).rejects.toThrow("GitHub API unavailable");
  });
});

describe("Docker release trust gate", () => {
  const release = read(".github/workflows/docker.yml");
  const ci = read(".github/workflows/ci.yml");

  it("requires explicit eligibility for every downstream release job", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Literal GitHub Actions output expression.
    expect(release).toContain("eligible: ${{ steps.verify.outputs.eligible }}");
    for (const job of ["plan", "build", "promote"]) {
      const block = release.split(`  ${job}:\n`)[1]?.split(/^ {2}[\w-]+:\n/m)[0];
      expect(block).toContain("    if: needs.gate.outputs.eligible == 'true'");
    }
  });

  it("starts publication only after successful CI for the current trusted main commit", () => {
    expect(release).toContain("workflow_call:");
    expect(release).not.toContain("workflow_run:");
    expect(release).not.toContain("workflow_dispatch:");
    expect(ci).toMatch(/^ {2}release:\n/m);
    expect(ci).toContain("needs: ci");
    expect(ci).toContain("if: always() && needs.ci.result == 'success'");
    expect(ci).toContain("needs.ci.result == 'success'");
    expect(ci).toContain("github.event_name == 'push'");
    expect(ci).toContain("github.ref == 'refs/heads/main'");
    expect(ci).toContain("uses: ./.github/workflows/docker.yml");
    expect(release).toContain('!["push", "schedule"].includes(context.eventName)');
    expect(release).toContain('context.ref !== "refs/heads/main"');
    expect(release).toContain("const candidate = context.sha");
    expect(release).toContain("heads/main");
  });

  it("pushes untagged candidates, audits all findings, and gates actionable findings", () => {
    expect(release).toContain("push-by-digest=true");
    expect(release).toContain("name-canonical=true");
    expect(release).toContain(["@", "$", "{{ steps.candidate.outputs.digest }}"].join(""));
    expect(release).toContain("severity: CRITICAL,HIGH");
    expect(release).toContain("- name: Audit exact candidate digest with Trivy");
    expect(release.match(/version: v0\.77\.0/g)).toHaveLength(2);
    expect(release).toContain('ignore-unfixed: "false"');
    expect(release).toContain('exit-code: "0"');
    expect(release).toContain("- name: Gate exact candidate digest with Trivy");
    expect(release).toContain('ignore-unfixed: "true"');
    expect(release).toContain("trivyignores: .trivyignore.yaml");
    expect(release).toContain('exit-code: "1"');
    const ignorePolicy = read(".trivyignore.yaml");
    for (const exception of ignorePolicy.split(/^ {2}- id: /m).slice(1)) {
      expect(exception).toMatch(/paths: \["[^"*]+"\]/);
      expect(exception).toMatch(/expired_at: \d{4}-\d{2}-\d{2}/);
      expect(exception).toMatch(/statement: \S/);
    }

    const gateStart = release.indexOf("- name: Gate exact candidate digest with Trivy");
    const gateEnd = release.indexOf("- name:", gateStart + 10);
    expect(gateStart).toBeGreaterThan(-1);
    expect(release.slice(gateStart, gateEnd)).not.toContain("ENABLE_CODE_SCANNING");
  });

  it("blocks affected PR images on the same actionable findings before the required aggregate", () => {
    const workflow = load(ci);
    const job = jobOf(workflow, "docker-build");
    const buildIndex = job.steps.findIndex((step) =>
      step.uses?.startsWith("docker/build-push-action@"),
    );
    const scanIndex = job.steps.findIndex((step) =>
      step.uses?.startsWith("aquasecurity/trivy-action@"),
    );
    const build = job.steps[buildIndex];
    if (!build) throw new Error("The docker-build job has no build step");
    expect(build.with).toMatchObject({ push: false, load: true });
    expect(scanIndex).toBeGreaterThan(buildIndex);
    const scan = job.steps[scanIndex];
    if (!scan) throw new Error("The docker-build job has no Trivy step");
    const mainScan = jobOf(load(release), "build").steps.find(
      (step) =>
        step.uses?.startsWith("aquasecurity/trivy-action@") && step.with?.["exit-code"] === "1",
    );
    expect(mainScan).toBeDefined();
    for (const key of [
      "version",
      "scanners",
      "vuln-type",
      "severity",
      "ignore-unfixed",
      "trivyignores",
      "exit-code",
    ]) {
      expect(scan.with?.[key], key).toEqual(mainScan?.with?.[key]);
    }
    expect(scan.uses).toBe(mainScan?.uses);
    expect(scan.with?.["image-ref"]).toBe(build.with?.tags);
    expect(scan.env).toMatchObject({ TRIVY_IMAGE_SRC: "docker" });
    expect(scan.if).toBeUndefined();
    expect(scan["continue-on-error"]).not.toBe(true);
    expect(job["continue-on-error"]).not.toBe(true);
    expect(job.permissions).toEqual({ contents: "read" });
    expect(job.steps.some((step) => step.uses?.startsWith("docker/login-action@"))).toBe(false);
    expect(jobOf(workflow, "ci").needs).toContain("docker-build");
  });

  it("boots the API image the pull request already built, on a private network", () => {
    const job = jobOf(load(ci), "docker-build");
    const builds = job.steps.filter((step) => step.uses?.startsWith("docker/build-push-action@"));
    const boots = job.steps.filter((step) => step.run?.includes("api-image-boot-check.sh"));
    expect(builds).toHaveLength(1);
    expect(boots).toHaveLength(1);
    const [build] = builds;
    const [boot] = boots;
    if (!build || !boot) throw new Error("The docker-build job lacks its build or boot step");
    expect(boot.if).toBe("matrix.app == 'api'");
    expect(boot.run).toContain("openmapx-ci:api");
    expect(boot["continue-on-error"]).not.toBe(true);
    expect(job.steps.indexOf(boot)).toBeGreaterThan(job.steps.indexOf(build));

    const script = readFileSync(resolve(root, "scripts/ci/api-image-boot-check.sh"), "utf8");
    expect(script).toContain("docker network create --internal");
    expect(script).toContain("pinned_image postgis");
    expect(script).toContain("pinned_image redis");
    expect(script).toContain("trap cleanup EXIT");
    expect(script).toContain("/api/status");
    // Waiting for a later answer would hide an API that starts serving unconnected.
    expect(script).toContain('((answer != 3)) || fail "the first status answer');
    expect(script).not.toMatch(/docker\s+(login|pull)|ghcr\.io/);
  });

  it("keeps the release layer cache in the registry, outside the evicting Actions cache", () => {
    const build = jobOf(load(release), "build").steps.find((step) =>
      step.uses?.startsWith("docker/build-push-action@"),
    );
    const expression = (value: string) => `\${{ ${value} }}`;
    const cacheRef = `type=registry,ref=${expression("env.IMAGE_PREFIX")}/${expression("matrix.app")}:buildcache`;
    expect(build?.with?.["cache-from"]).toBe(cacheRef);
    const cacheTo = String(build?.with?.["cache-to"]);
    expect(cacheTo.startsWith(`${cacheRef},`)).toBe(true);
    expect(cacheTo.split(",")).toEqual(
      expect.arrayContaining([
        `mode=${expression("matrix.app == 'api' && 'min' || 'max'")}`,
        "image-manifest=true",
        "ignore-error=true",
      ]),
    );
    expect(release).not.toContain("type=gha");
  });

  it("publishes immutable image tags before advancing the complete release pointer", () => {
    expect(release).toMatch(/^ {2}promote:\n/m);
    expect(release).toContain("needs: [gate, plan, build]");
    expect(release).toContain("RELEASE_MANIFEST_IMAGE");
    expect(release).toContain("release-manifest.json");
    expect(release).toContain("docker buildx imagetools create");
    expect(release).toContain("${" + "RELEASE_SHA}");
    expect(release).toContain('"$' + '{RELEASE_MANIFEST_IMAGE}:main"');

    const build = release.indexOf("push-by-digest=true");
    const scan = release.indexOf("Gate exact candidate digest with Trivy");
    const immutablePromotion = release.indexOf('"$' + "{IMAGE}:$" + '{RELEASE_SHA}"');
    const releasePointer = release.indexOf('"$' + '{RELEASE_MANIFEST_IMAGE}:main"');
    expect(build).toBeLessThan(scan);
    expect(scan).toBeLessThan(immutablePromotion);
    expect(immutablePromotion).toBeLessThan(releasePointer);

    const promoteStart = release.indexOf("  promote:\n");
    const promoteJob = release.slice(promoteStart);
    expect(promoteJob).not.toContain("matrix:");
  });

  it("promotes attempt-one artifacts when attempt two reruns only failed jobs", () => {
    const promotionStart = release.indexOf(
      "- name: Promote every scanned digest to SHA and assemble the release manifest",
    );
    const promotionEnd = release.indexOf(
      "- name: Publish the immutable release manifest",
      promotionStart,
    );
    const promotionStep = release.slice(promotionStart, promotionEnd);
    const run = promotionStep.match(/ {8}run: \|\n([\s\S]*)/)?.[1];
    if (run === undefined) throw new Error("promotion step is missing its shell script");
    const script = run
      .split("\n")
      .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
      .join("\n");

    const temp = mkdtempSync(join(tmpdir(), "openmapx-release-contract-"));
    try {
      const bin = join(temp, "bin");
      mkdirSync(bin);
      for (const app of ["api", "web", "data-manager", "cli", "transitous-runner"]) {
        const digestDir = join(temp, "digests", `docker-digest-${app}-1`);
        mkdirSync(digestDir, { recursive: true });
        writeFileSync(join(digestDir, "a".repeat(64)), "");
      }
      const apps = ["api", "web", "data-manager", "cli", "transitous-runner"];
      const buildMetadata = {
        version: 1,
        images: Object.fromEntries(
          apps.map((app) => [
            app,
            {
              inputHash: "c".repeat(64),
              sourceRevision: "a".repeat(40),
              builtAt: "2026-09-05T12:00:00.000Z",
            },
          ]),
        ),
      };
      mkdirSync(join(temp, "source/apps/api/src/db/migrations/meta"), { recursive: true });
      writeFileSync(
        join(temp, "source/apps/api/src/db/migrations/meta/_journal.json"),
        JSON.stringify({
          entries: [
            { idx: 0, tag: "0000_initial", when: 1 },
            { idx: 1, tag: "0001_newest_change", when: 1794754360788 },
          ],
        }),
      );
      mkdirSync(join(temp, "source/scripts/ci"), { recursive: true });
      copyFileSync(
        resolve(import.meta.dirname, "ci/await-registry-digest.sh"),
        join(temp, "source/scripts/ci/await-registry-digest.sh"),
      );
      writeFileSync(
        join(temp, "source/release-floor.json"),
        JSON.stringify({ version: 1, upgradeFloor: null }),
      );
      const git = join(bin, "git");
      writeFileSync(
        git,
        '#!/usr/bin/env sh\nif [ "$3" = "rev-list" ]; then echo "4211"; exit 0; fi\nexit 1\n',
      );
      chmodSync(git, 0o755);
      mkdirSync(join(temp, "release-plan"));
      writeFileSync(
        join(temp, "release-plan/release-plan.json"),
        JSON.stringify({
          version: 1,
          release: `${"a".repeat(40)}-1-1`,
          sourceRevision: "a".repeat(40),
          images: apps.map((app) => ({ app, rebuild: true })),
          buildMetadata,
        }),
      );
      const docker = join(bin, "docker");
      writeFileSync(
        docker,
        '#!/usr/bin/env sh\nif [ "$3" = "inspect" ]; then echo "sha256:' +
          "a".repeat(64) +
          '"; fi\n',
      );
      chmodSync(docker, 0o755);
      const scriptPath = join(temp, "promote.sh");
      writeFileSync(scriptPath, script);

      execFileSync("bash", ["-eu", scriptPath], {
        cwd: temp,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_RUN_ID: "1",
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_REPOSITORY: "OpenMapX/openmapx",
          GITHUB_EVENT_NAME: "push",
          IMAGE_PREFIX: "example.invalid/openmapx",
          RELEASE_MANIFEST_IMAGE: "example.invalid/openmapx/release-manifest",
          RELEASE_SHA: "a".repeat(40),
          RELEASE_ID: `${"a".repeat(40)}-1-2`,
        },
      });

      expect(
        JSON.parse(readFileSync(join(temp, "release-manifest", "release-manifest.json"), "utf8")),
      ).toEqual({
        schemaVersion: 1,
        release: `${"a".repeat(40)}-1-2`,
        buildMetadata,
        databaseMigrationHead: { tag: "0001_newest_change", when: 1794754360788 },
        stateEpoch: RELEASE_STATE_EPOCH,
        sourceSequence: 4211,
        createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
        producer: {
          repository: "OpenMapX/openmapx",
          workflowPath: ".github/workflows/ci.yml",
          sourceRevision: "a".repeat(40),
          runId: 1,
          runAttempt: 2,
          event: "push",
        },
        images: {
          api: `example.invalid/openmapx/api@sha256:${"a".repeat(64)}`,
          web: `example.invalid/openmapx/web@sha256:${"a".repeat(64)}`,
          "data-manager": `example.invalid/openmapx/data-manager@sha256:${"a".repeat(64)}`,
          cli: `example.invalid/openmapx/cli@sha256:${"a".repeat(64)}`,
          "transitous-runner": `example.invalid/openmapx/transitous-runner@sha256:${"a".repeat(64)}`,
        },
      });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("requires one canonical digest artifact per image and a fail-closed docs image reference", () => {
    expect(release).toContain('[[ ! "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]');
    expect(release).toContain(
      'digest_files=("digests/docker-digest-$' + "{app}-$" + '{GITHUB_RUN_ID}"/*)',
    );
    expect(release).toContain(
      '[ "$' + '{#digest_files[@]}" -ne 1 ] || [ ! -f "$' + '{digest_files[0]}" ]',
    );

    const docsReadme = read("docs/README.md");
    expect(docsReadme).toContain("docker pull ghcr.io/openmapx/docs:latest");
    expect(docsReadme).not.toContain("docker pull ghcr.io/openmapx/release-manifest:main");
    expect(docsReadme).toContain(String.raw`^ghcr\\.io/openmapx/docs@sha256:[0-9a-f]{64}$`);
    expect(docsReadme).toContain("export OPENMAPX_DOCS_IMAGE");
  });

  it("builds only affected deployable Docker targets without publishing on pull requests", () => {
    expect(ci).not.toContain("dorny/paths-filter@");
    expect(ci).toContain('node scripts/docker-release-plan.mjs changed "$BASE_SHA" "$HEAD_SHA"');
    // The selection runs in `select`, so the builds queue for one runner less.
    expect(ci).toContain(`docker-apps: \${{ steps.docker.outputs.apps }}`);
    expect(ci).toMatch(/^ {2}docker-build:\n/m);
    expect(ci).toContain(`app: \${{ fromJSON(needs.select.outputs['docker-apps']) }}`);
    expect(ci).toMatch(/^ {2}docker-build:\n {4}name: .*\n {4}needs: select\n/m);
    expect(ci).toContain("needs.select.outputs['docker-apps'] != '[]'");
    expect(ci).toContain("push: false");
    expect(ci).toMatch(/needs:\s*\[[^\]]*\bdocker-build\b[^\]]*\]/);
    expect(read("apps/web/Dockerfile")).toContain(
      "COPY apps/api/openapi.json apps/api/openapi.json",
    );
    for (const dockerfile of [
      "apps/api/Dockerfile",
      "apps/web/Dockerfile",
      "services/data-manager/Dockerfile",
    ]) {
      expect(read(dockerfile)).toContain("rm -rf /usr/local/lib/node_modules/npm");
    }
    expect(read("apps/api/Dockerfile")).toContain("image-size@*");
    // The API build reuses the frozen dependency install offline, and the
    // runtime ships the shared translator with its production dependencies.
    const apiDockerfile = read("apps/api/Dockerfile");
    expect(apiDockerfile).toContain(
      "RUN --network=none pnpm --config.verify-deps-before-run=false build",
    );
    const apiRunner = apiDockerfile.split("# Production image")[1];
    expect(apiRunner).toContain("COPY packages/i18n/ packages/i18n/");
    expect(apiRunner).toContain(
      "COPY --from=prod-deps /app/packages/i18n/node_modules ./packages/i18n/node_modules",
    );
    // Bundled images install only the packages their bundles load, which
    // leaves out the mobile toolchain's image-size with everything else.
    for (const dockerfile of [
      "packages/cli/Dockerfile",
      "apps/transitous-runner/Dockerfile",
      "services/data-manager/Dockerfile",
    ]) {
      expect(read(dockerfile)).toContain("--from=runtime-packages /runtime/node_modules");
    }
    expect(read("apps/transitous-runner/Dockerfile")).toContain("build-gtfsclean.sh");
    // Upstream Python and gtfsclean run only in the runner.
    expect(read("services/data-manager/Dockerfile")).not.toMatch(
      /build-gtfsclean|bin\/gtfsclean|python3|pip3/,
    );
    expect(read("apps/transitous-runner/build-gtfsclean.sh")).toContain(
      "golang.org/x/text@v0.45.0",
    );
  });

  it("builds and promotes only the five application images without privacy evidence", () => {
    const matrixApps = [...release.matchAll(/^ {10}- app: (\S+)$/gm)].map((match) => match[1]);
    expect(matrixApps).toEqual(["api", "web", "data-manager", "cli", "transitous-runner"]);
    expect(release).not.toMatch(/validate-privacy|privacyReleaseValidation/);
    expect(release).toContain("for app in api web data-manager cli transitous-runner; do");
    expect(release).toContain(
      "RELEASE_ID: $" + "{{ github.sha }}-$" + "{{ github.run_id }}-$" + "{{ github.run_attempt }}",
    );
    expect(release).toContain("runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT)");
  });

  it("writes sourceSequence from the first-parent count and copies the floor file", () => {
    expect(release).toContain("fetch-depth: 0");
    expect(release).toContain("filter: tree:0");
    expect(release).toContain("rev-list --count --first-parent");
    expect(release).toContain("release-floor.json");
  });

  describe("release-floor.json validation in the promotion step", () => {
    function runPromoteWithFloor(floorFile: unknown) {
      const promotionStart = release.indexOf(
        "- name: Promote every scanned digest to SHA and assemble the release manifest",
      );
      const promotionEnd = release.indexOf(
        "- name: Publish the immutable release manifest",
        promotionStart,
      );
      const promotionStep = release.slice(promotionStart, promotionEnd);
      const run = promotionStep.match(/ {8}run: \|\n([\s\S]*)/)?.[1];
      if (run === undefined) throw new Error("promotion step is missing its shell script");
      const script = run
        .split("\n")
        .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
        .join("\n");

      const temp = mkdtempSync(join(tmpdir(), "openmapx-floor-contract-"));
      try {
        const bin = join(temp, "bin");
        mkdirSync(bin);
        const apps = ["api", "web", "data-manager", "cli", "transitous-runner"];
        for (const app of apps) {
          const digestDir = join(temp, "digests", `docker-digest-${app}-1`);
          mkdirSync(digestDir, { recursive: true });
          writeFileSync(join(digestDir, "a".repeat(64)), "");
        }
        const buildMetadata = {
          version: 1,
          images: Object.fromEntries(
            apps.map((app) => [
              app,
              {
                inputHash: "c".repeat(64),
                sourceRevision: "a".repeat(40),
                builtAt: "2026-09-05T12:00:00.000Z",
              },
            ]),
          ),
        };
        mkdirSync(join(temp, "source/apps/api/src/db/migrations/meta"), { recursive: true });
        writeFileSync(
          join(temp, "source/apps/api/src/db/migrations/meta/_journal.json"),
          JSON.stringify({
            entries: [{ idx: 0, tag: "0000_initial", when: 1 }],
          }),
        );
        mkdirSync(join(temp, "source/scripts/ci"), { recursive: true });
        copyFileSync(
          resolve(import.meta.dirname, "ci/await-registry-digest.sh"),
          join(temp, "source/scripts/ci/await-registry-digest.sh"),
        );
        writeFileSync(join(temp, "source/release-floor.json"), JSON.stringify(floorFile));
        const git = join(bin, "git");
        writeFileSync(
          git,
          '#!/usr/bin/env sh\nif [ "$3" = "rev-list" ]; then echo "4211"; exit 0; fi\nexit 1\n',
        );
        chmodSync(git, 0o755);
        mkdirSync(join(temp, "release-plan"));
        writeFileSync(
          join(temp, "release-plan/release-plan.json"),
          JSON.stringify({
            version: 1,
            release: `${"a".repeat(40)}-1-1`,
            sourceRevision: "a".repeat(40),
            images: apps.map((app) => ({ app, rebuild: true })),
            buildMetadata,
          }),
        );
        const docker = join(bin, "docker");
        writeFileSync(
          docker,
          '#!/usr/bin/env sh\nif [ "$3" = "inspect" ]; then echo "sha256:' +
            "a".repeat(64) +
            '"; fi\n',
        );
        chmodSync(docker, 0o755);
        const scriptPath = join(temp, "promote.sh");
        writeFileSync(scriptPath, script);

        execFileSync("bash", ["-eu", scriptPath], {
          cwd: temp,
          stdio: "pipe",
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            GITHUB_RUN_ID: "1",
            GITHUB_RUN_ATTEMPT: "1",
            GITHUB_REPOSITORY: "OpenMapX/openmapx",
            GITHUB_EVENT_NAME: "push",
            IMAGE_PREFIX: "example.invalid/openmapx",
            RELEASE_MANIFEST_IMAGE: "example.invalid/openmapx/release-manifest",
            RELEASE_SHA: "a".repeat(40),
            RELEASE_ID: `${"a".repeat(40)}-1-1`,
          },
        });
        return JSON.parse(
          readFileSync(join(temp, "release-manifest", "release-manifest.json"), "utf8"),
        );
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    }

    it("copies a valid upgradeFloor with or without a reason", () => {
      const withReason = runPromoteWithFloor({
        version: 1,
        upgradeFloor: {
          sourceSequence: 4211,
          release: "v2028.1.0-beta.1",
          reason: "r".repeat(500),
        },
      });
      expect(withReason.upgradeFloor).toEqual({
        sourceSequence: 4211,
        release: "v2028.1.0-beta.1",
        reason: "r".repeat(500),
      });

      const withoutReason = runPromoteWithFloor({
        version: 1,
        upgradeFloor: {
          sourceSequence: 4000,
          release: "v2027.4.1",
        },
      });
      expect(withoutReason.upgradeFloor).toEqual({
        sourceSequence: 4000,
        release: "v2027.4.1",
      });
    });

    it.each([
      ["non-integer sourceSequence", { sourceSequence: "4000", release: "v1.0.0", reason: "x" }],
      ["non-positive sourceSequence", { sourceSequence: 0, release: "v1.0.0", reason: "x" }],
      [
        "sourceSequence greater than computed sequence",
        { sourceSequence: 4212, release: "v1.0.0", reason: "x" },
      ],
      ["release without v prefix", { sourceSequence: 4000, release: "1.0.0", reason: "x" }],
      ["non-semver release", { sourceSequence: 4000, release: "v1.0", reason: "x" }],
      [
        "reason longer than 500 characters",
        { sourceSequence: 4000, release: "v1.0.0", reason: "r".repeat(501) },
      ],
      ["non-string reason", { sourceSequence: 4000, release: "v1.0.0", reason: 42 }],
    ])("rejects an invalid upgradeFloor: %s", (_label, upgradeFloor) => {
      expect(() => runPromoteWithFloor({ version: 1, upgradeFloor })).toThrow();
    });
  });
});

describe("the CLI image labels", () => {
  it("labels the CLI image with the release-helper interface versions", () => {
    const dockerfile = read("packages/cli/Dockerfile");
    const runner = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
    expect(runner).toContain(" AS runner\n");
    expect(runner).toContain('LABEL openmapx.release-helper.versions="1"\n');
  });

  it("bundles the release helper at the entry the launch runs, and copies it into the image", async () => {
    const { RUNTIME_BUNDLES } = await import("./build-runtime-bundles.mjs");
    const { RELEASE_HELPER_ENTRY } = await import(
      "../packages/core/src/ops/release-helper-records"
    );
    const cli = RUNTIME_BUNDLES.cli;
    expect(RELEASE_HELPER_ENTRY).toBe("dist/release-helper.mjs");
    expect(cli.outdir).toBe("packages/cli/dist");
    expect(cli.entries["release-helper"]).toBe("packages/cli/src/release-helper/main.ts");
    expect(read("packages/cli/Dockerfile")).toContain(
      "COPY --chown=node:node --from=bundle /app/packages/cli/dist ./packages/cli/dist\n",
    );
  });

  it("embeds infra/docker/.env.example, which openmapx init copies, and no other .env file", () => {
    const rules = read(".dockerignore").split(/\r?\n/);
    expect(rules).toContain("!infra/docker/.env.example");
    expect(dockerIgnoreExcludes("infra/docker/.env.example", rules)).toBe(false);
    for (const path of ["infra/docker/.env", "infra/docker/.env.local", "apps/api/.env"])
      expect(dockerIgnoreExcludes(path, rules)).toBe(true);
    const dockerfile = read("packages/cli/Dockerfile");
    const bundle = dockerfile.slice(
      dockerfile.indexOf(" AS bundle\n"),
      dockerfile.indexOf(" AS runtime-packages\n"),
    );
    expect(bundle).toMatch(/\n {4}infra\/docker\/\.env\.example \\\n/);
  });
});
