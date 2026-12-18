import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { dockerStages, stageInputs } from "./docker-inputs.mjs";
import {
  coversPath,
  createReleasePlan,
  dockerInputs,
  imageFingerprint,
  lockfileSubgraph,
  type ReadFile,
  type ReleasePlan,
  selectChangedTargets,
  targets,
  trackedTree,
} from "./docker-release-plan.mjs";
import { nth } from "./fixtures/nth.ts";

const revision = "b".repeat(40);
const now = "2026-09-12T12:00:00.000Z";
const treeFiles: ReadonlyArray<readonly [string, string]> = [
  ["apps/api/src/server.ts", "api"],
  ["apps/web/src/page.tsx", "web"],
  ["packages/shared/index.ts", "shared"],
  ["docs/page.md", "docs"],
  ["pnpm-lock.yaml", "lock"],
  ["README.md", "readme"],
];
const tree = treeFiles.map(([path, contents]) => ({
  path,
  mode: "100644",
  oid: createHash("sha1").update(contents).digest("hex"),
}));
const dockerfiles: Record<string, string> = Object.fromEntries(
  targets.map((target) => [
    target.dockerfile,
    target.app === "docs"
      ? "FROM scratch\nCOPY . /docs\n"
      : `FROM scratch\nCOPY apps/${target.app}/ /app\nCOPY packages/ /packages\nCOPY pnpm-lock.yaml /app/\n`,
  ]),
);
const options = {
  revision,
  now,
  tree,
  readDockerfile: readFrom(dockerfiles),
};

function baseline() {
  const plan = createReleasePlan(options);
  return {
    schemaVersion: 1,
    release: revision,
    images: Object.fromEntries(
      targets.map((target, i) => [
        target.app,
        `ghcr.io/openmapx/${target.app}@sha256:${String(i + 1).repeat(64)}`,
      ]),
    ),
    buildMetadata: plan.buildMetadata,
  };
}

function plannedImage(plan: ReleasePlan, app: string) {
  const image = plan.images.find((candidate) => candidate.app === app);
  if (!image) throw new Error(`No planned image for ${app}`);
  return image;
}

function apiMetadata(plan: Pick<ReleasePlan, "buildMetadata">) {
  const metadata = plan.buildMetadata.images.api;
  if (!metadata) throw new Error("No build metadata for api");
  return metadata;
}

/** A `ReadFile` over in-memory files that fails for a missing one, as reading the disk does. */
function readFrom(files: Readonly<Record<string, string>>): ReadFile {
  return (path) => {
    const text = files[path];
    if (text === undefined) throw new Error(`ENOENT: ${path}`);
    return text;
  };
}

describe("Dockerfile build input coverage", () => {
  it("covers sources across stages, including JSON, flags, globs and directories", () => {
    expect(
      dockerInputs(
        'FROM scratch\nCOPY --chown=1:1 package.json pnpm-lock.yaml /app/\nCOPY ["apps/web/", "/app/"]\nCOPY --exclude=*/package.json packages/ /app/\nCOPY assets/*.png /assets/\nCOPY --from=build /app /runtime\n',
        ".",
      ),
    ).toEqual(["package.json", "pnpm-lock.yaml", "apps/web", "packages", "assets/*.png"]);
  });
  it("treats the build workflow and the planner's own code as inputs of every image, not ci.yml", () => {
    const readDockerfile = (path: string) =>
      readFileSync(resolve(import.meta.dirname, "..", path), "utf8");
    for (const [path, expected] of [
      [".github/workflows/docker.yml", targets.length],
      ["scripts/docker-release-plan.mjs", targets.length],
      ["scripts/docker-inputs.mjs", targets.length],
      [".github/workflows/ci.yml", 0],
    ] as const) {
      const selected = selectChangedTargets({
        changedPaths: [path],
        readDockerfile,
        candidates: targets,
      });
      expect(selected, path).toHaveLength(expected);
    }
  });
  it("covers only the files a glob matches, and everything below a matched directory", () => {
    const inputs = dockerInputs(
      "COPY --parents packages/*/package.json ./\nCOPY --parents packages/core/ ./\nCOPY a/[ab].txt /b/\n",
      ".",
    );
    expect(inputs).toEqual(["packages/*/package.json", "packages/core", "a"]);
    expect(coversPath(inputs, "packages/web/package.json")).toBe(true);
    expect(coversPath(inputs, "packages/web/src/index.ts")).toBe(false);
    expect(coversPath(inputs, "packages/core/src/index.ts")).toBe(true);
    expect(coversPath(inputs, "packages/package.json")).toBe(false);
    expect(coversPath(["apps/*"], "apps/web/src/page.tsx")).toBe(true);
    expect(coversPath(["file?.txt"], "file1.txt")).toBe(true);
    expect(coversPath(["file?.txt"], "file12.txt")).toBe(false);
    expect(coversPath(["a.b"], "aXb")).toBe(false);
    expect(coversPath(["a.*"], "aXb")).toBe(false);
  });
  it.each([
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Docker build argument syntax.
    "COPY ${SOURCE} /app",
    "RUN --mount=type=bind,target=/src make",
    "COPY <<EOF /app",
    "ONBUILD COPY hidden /app",
    "COPY --unknown=value src /app",
  ])("uses the whole context for unsupported input syntax: %s", (instruction) => {
    expect(dockerInputs(`FROM scratch\n${instruction}\n`, "docs")).toEqual(["docs"]);
  });
  it("keeps a literal COPY source containing parentheses", () => {
    expect(dockerInputs("COPY apps/web/src/app/(legal)/ /app\n", ".")).toEqual([
      "apps/web/src/app/(legal)",
    ]);
  });

  it("selects pull-request builds from the same Docker inputs as release fingerprints", () => {
    const selected = selectChangedTargets({
      changedPaths: ["packages/mobility-core/src/index.ts"],
      readDockerfile: (path: string) =>
        readFileSync(resolve(import.meta.dirname, "..", path), "utf8"),
    });

    expect(selected).toEqual(["api", "web", "data-manager", "cli", "transitous-runner"]);
  });
  it.each([
    ["packages/brands/src/index.ts", ["api", "web"]],
    ["packages/brands/package.json", ["api", "web"]],
    ["services/data-manager/src/jobs/example.ts", ["api", "data-manager"]],
    ["infra/docker/transitous.lock.json", ["data-manager", "cli"]],
  ])("rebuilds only the images that copy %s", (changed, expected) => {
    expect(
      selectChangedTargets({
        changedPaths: [changed],
        readDockerfile: (path: string) =>
          readFileSync(resolve(import.meta.dirname, "..", path), "utf8"),
        candidates: targets,
      }),
    ).toEqual(expected);
  });
});

describe("docs PR validation input coverage", () => {
  it.each([
    "docs/docs/developer/ci-performance.md",
    "docs/Dockerfile",
    "docs/.dockerignore",
    "docs/pnpm-lock.yaml",
    "docs/patches/image-size+2.0.2.patch",
    ".github/workflows/docs.yml",
    ".trivyignore.yaml",
    ".nvmrc",
  ])("retains a single docs target for edits or deletions of %s", (path) => {
    const selected = selectChangedTargets({
      changedPaths: [path],
      readDockerfile: (file: string) =>
        readFileSync(resolve(import.meta.dirname, "..", file), "utf8"),
    });
    expect(selected.filter((target: string) => target === "docs")).toEqual(["docs"]);
  });
});

describe("selective release planning", () => {
  it("cold-builds the CLI when the previous release shipped the operations service", () => {
    const previous = baseline();
    const { cli, ...images } = previous.images;
    const { cli: metadata, ...builds } = previous.buildMetadata.images;
    if (!cli || !metadata) throw new Error("Missing CLI fixture");
    const legacy = {
      ...previous,
      images: { ...images, "ops-agent": cli.replace("/cli@", "/ops-agent@") },
      buildMetadata: { ...previous.buildMetadata, images: { ...builds, "ops-agent": metadata } },
    };
    const plan = createReleasePlan({ ...options, previous: legacy });
    expect(plan.images.filter((image) => image.rebuild).map((image) => image.app)).toEqual(["cli"]);
    expect(plannedImage(plan, "cli")).toMatchObject({
      refresh: true,
      reason: "bootstrap",
      digest: "",
    });
    expect(plan.buildMetadata.images).not.toHaveProperty("ops-agent");
    legacy.images["ops-agent"] = cli;
    expect(() => createReleasePlan({ ...options, previous: legacy })).toThrow(
      "Invalid previous release image: ops-agent",
    );
    legacy.images["ops-agent"] = cli.replace("/cli@", "/ops-agent@");
    legacy.buildMetadata.images["ops-agent"] = { ...metadata, inputHash: "invalid" };
    expect(() => createReleasePlan({ ...options, previous: legacy })).toThrow(
      "Invalid previous build metadata: ops-agent",
    );
  });

  it("bootstraps every published image without a previous release", () => {
    expect(createReleasePlan(options).images.map((image) => image.app)).toEqual(
      targets.map((target) => target.app),
    );
    expect(createReleasePlan(options).images.every((image) => image.rebuild)).toBe(true);
  });
  it.each([`ghcr.io/openmapx/docs@sha256:${"a".repeat(64)}`, "ghcr.io/openmapx/docs:latest"])(
    "ignores unrelated docs image metadata in a previous release (%s)",
    (docs) => {
      const previous = baseline();
      const plan = createReleasePlan({
        ...options,
        previous: { ...previous, images: { ...previous.images, docs } },
      });
      expect(plan).toEqual(createReleasePlan({ ...options, previous }));
    },
  );
  it("plans against a previous release that still lists the retired transitous-tools image", () => {
    const previous = baseline();
    const apiBuild = previous.buildMetadata.images.api;
    if (!apiBuild) throw new Error("No build metadata for api");
    const retired = {
      ...previous,
      images: {
        ...previous.images,
        "transitous-tools": `ghcr.io/openmapx/transitous-tools@sha256:${"9".repeat(64)}`,
      },
      buildMetadata: {
        ...previous.buildMetadata,
        images: { ...previous.buildMetadata.images, "transitous-tools": apiBuild },
      },
    };
    const plan = createReleasePlan({ ...options, revision: "c".repeat(40), previous: retired });
    expect(Object.keys(plan.buildMetadata.images).sort()).toEqual(
      targets.map((target) => target.app).sort(),
    );
    expect(plan.images.map((image) => image.app)).not.toContain("transitous-tools");
    expect(plan.images.every((image) => !image.rebuild)).toBe(true);
  });
  it("reuses all unchanged digests despite a new release revision", () => {
    const previous = baseline();
    const plan = createReleasePlan({ ...options, revision: "c".repeat(40), previous });
    expect(plan.images.map((image) => image.rebuild)).toEqual(Array(targets.length).fill(false));
    expect(plan.buildMetadata).toEqual(previous.buildMetadata);
    expect(plannedImage(plan, "api").digest).toBe(`sha256:${"1".repeat(64)}`);
  });
  it("gives producer attempts distinct identities and accepts older baselines", () => {
    const first = createReleasePlan({ ...options, releaseId: `${revision}-124-1` });
    const next = createReleasePlan({
      ...options,
      releaseId: `${revision}-124-2`,
      previous: { ...baseline(), release: `${revision}-122-1` },
      force: true,
    });
    expect(next.release).not.toBe(first.release);
    expect(next.sourceRevision).toBe(first.sourceRevision);
    expect(next.images.every((image) => image.rebuild)).toBe(true);
    expect(() => createReleasePlan({ ...options, releaseId: `${revision}-124-0` })).toThrow();
    expect(() => createReleasePlan({ ...options, releaseId: `${"c".repeat(40)}-124` })).toThrow();
  });
  it("does not rebuild application images for a docs edit", () => {
    const changed = tree.map((entry) =>
      entry.path === "docs/page.md" ? { ...entry, oid: "0".repeat(40) } : entry,
    );
    const plan = createReleasePlan({ ...options, tree: changed, previous: baseline() });
    expect(plan.images.filter((image) => image.rebuild).map((image) => image.app)).toEqual([]);
  });
  it.each(["packages/shared/index.ts", "pnpm-lock.yaml"])(
    "rebuilds every root app copying %s",
    (path) => {
      const changed = tree.map((entry) =>
        entry.path === path ? { ...entry, oid: "0".repeat(40) } : entry,
      );
      const plan = createReleasePlan({ ...options, tree: changed, previous: baseline() });
      expect(plan.images.filter((image) => image.rebuild).map((image) => image.app)).toEqual([
        "api",
        "web",
        "data-manager",
        "cli",
        "transitous-runner",
      ]);
    },
  );
  it("compares to the successful release, retaining changes from an intervening failed release", () => {
    const previous = baseline();
    const changed = tree.filter((entry) => entry.path !== "apps/api/src/server.ts");
    const failed = createReleasePlan({
      ...options,
      revision: "c".repeat(40),
      tree: changed,
      previous,
    });
    const next = createReleasePlan({
      ...options,
      revision: "d".repeat(40),
      tree: changed,
      previous,
    });
    expect(plannedImage(next, "api").rebuild).toBe(true);
    expect(apiMetadata(next).inputHash).toBe(apiMetadata(failed).inputHash);
  });
  it("preserves original build age on reuse and refreshes without cache after seven days", () => {
    const previous = baseline();
    const reused = createReleasePlan({ ...options, now: "2026-09-18T12:00:00.000Z", previous });
    expect(apiMetadata(reused).builtAt).toBe(now);
    const refreshed = createReleasePlan({
      ...options,
      now: "2026-09-19T12:00:00.000Z",
      previous: { ...previous, buildMetadata: reused.buildMetadata },
    });
    expect(refreshed.images.every((image) => image.rebuild && image.refresh)).toBe(true);
  });
  it("forces no-cache rebuilds on request", () => {
    expect(
      createReleasePlan({ ...options, previous: baseline(), force: true }).images.every(
        (image) => image.refresh,
      ),
    ).toBe(true);
  });
  it("keeps the cold-refresh deadline across cached source rebuilds and retries failed refreshes", () => {
    const previous = baseline();
    const changed = tree.map((entry) =>
      entry.path === "apps/api/src/server.ts" ? { ...entry, oid: "0".repeat(40) } : entry,
    );
    const cached = createReleasePlan({
      ...options,
      tree: changed,
      previous,
      now: "2026-09-18T12:00:00.000Z",
    });
    expect(cached.images.find((image) => image.app === "api")).toMatchObject({
      rebuild: true,
      refresh: false,
    });
    expect(cached.buildMetadata.images.api).toMatchObject({
      builtAt: "2026-09-18T12:00:00.000Z",
      coldRefreshedAt: now,
    });
    const published = { ...previous, buildMetadata: cached.buildMetadata };
    for (const attemptAt of ["2026-09-19T12:00:00.000Z", "2026-09-20T12:00:00.000Z"]) {
      // Neither failed attempt advances release-manifest:latest.
      const attempt = createReleasePlan({
        ...options,
        tree: changed,
        previous: published,
        now: attemptAt,
      });
      expect(attempt.images.every((image) => image.refresh)).toBe(true);
      expect(apiMetadata(attempt).coldRefreshedAt).toBe(attemptAt);
    }
    const successful = createReleasePlan({
      ...options,
      tree: changed,
      previous: published,
      now: "2026-09-20T12:00:00.000Z",
    });
    const next = createReleasePlan({
      ...options,
      tree: changed,
      previous: { ...previous, buildMetadata: successful.buildMetadata },
      now: "2026-09-21T12:00:00.000Z",
    });
    expect(next.images.every((image) => !image.rebuild)).toBe(true);
    expect(apiMetadata(next).coldRefreshedAt).toBe("2026-09-20T12:00:00.000Z");
  });
  it("cold-builds a bootstrap release and records its refresh date", () => {
    const bootstrap = createReleasePlan(options);
    expect(bootstrap.images.every((image) => image.refresh)).toBe(true);
    expect(apiMetadata(bootstrap).coldRefreshedAt).toBe(now);
  });
  it("refreshes an image with a future cold-refresh clock", () => {
    const previous = baseline();
    apiMetadata(previous).coldRefreshedAt = "2026-09-13T12:00:00.000Z";
    const plan = createReleasePlan({ ...options, previous });
    expect(plan.images.filter((image) => image.refresh).map((image) => image.app)).toEqual(["api"]);
  });
  it.each(["tomorrow", null, "", undefined])(
    "rejects malformed cold-refresh metadata: %s",
    (value) => {
      const previous = baseline();
      // Deliberately malformed metadata, including non-string values.
      apiMetadata(previous).coldRefreshedAt = value as string;
      expect(() => createReleasePlan({ ...options, previous })).toThrow();
    },
  );
  it.each(["tag", "missing", "metadata", "timestamp", "build metadata"])(
    "rejects invalid baseline %s",
    (kind) => {
      const previous = baseline();
      if (kind === "tag") previous.images.api = "ghcr.io/openmapx/api:latest";
      if (kind === "missing") delete previous.images.api;
      if (kind === "build metadata") delete (previous as { buildMetadata?: unknown }).buildMetadata;
      if (kind === "metadata") apiMetadata(previous).inputHash = "bad";
      if (kind === "timestamp") apiMetadata(previous).builtAt = "tomorrow";
      expect(() => createReleasePlan({ ...options, previous })).toThrow();
    },
  );
  it("includes file names and modes, so renames and executable changes invalidate inputs", () => {
    const target = nth(targets, 0);
    const hash = imageFingerprint({ ...options, target });
    for (const changed of [
      tree.map((entry) => ({ ...entry, path: `${entry.path}.renamed` })),
      tree.map((entry) => ({ ...entry, mode: "100755" })),
    ]) {
      expect(imageFingerprint({ ...options, target, tree: changed })).not.toBe(hash);
    }
  });
  it("keeps the planner's targets identical to the static publishing matrix", () => {
    const workflow = readFileSync(
      resolve(import.meta.dirname, "../.github/workflows/docker.yml"),
      "utf8",
    );
    const jobs = Object.values(parse(workflow).jobs) as Array<{
      strategy?: {
        matrix?: { include?: Array<{ app: string; context: string; dockerfile: string }> };
      };
    }>;
    const matrix = jobs
      .flatMap((job) => job.strategy?.matrix?.include ?? [])
      .filter((entry) => entry.dockerfile);
    expect(targets).toEqual(matrix);
  });
  it("covers the actual repository's copied inputs", async () => {
    const root = resolve(import.meta.dirname, "..");
    const actual = {
      ...options,
      tree: trackedTree(root),
      readDockerfile: (path: string) => readFileSync(resolve(root, path), "utf8"),
    };
    const plan = createReleasePlan(actual);
    expect(plan.images.map((image) => image.app)).toEqual(targets.map((target) => target.app));
    const changedTree = actual.tree.map((entry: { path: string; oid: string; mode: string }) =>
      entry.path === "docs/docs/install/upgrading.md" ? { ...entry, oid: "0".repeat(40) } : entry,
    );
    expect(changedTree).not.toEqual(actual.tree);
    const previous = {
      ...baseline(),
      buildMetadata: plan.buildMetadata,
    };
    const docsOnly = createReleasePlan({ ...actual, tree: changedTree, previous });
    expect(docsOnly.images.filter((image) => image.rebuild).map((image) => image.app)).toEqual([]);

    const sources = dockerInputs(actual.readDockerfile("apps/transitous-runner/Dockerfile"), ".");
    expect(sources).toContain("packages/core");
    expect(sources).not.toContain("packages");
    expect(sources).toContain("apps/transitous-runner/requirements.txt");
  });
});

describe("lockfile contribution to image fingerprints", () => {
  const lockfileText = (
    overrides: { webVersion?: string; agentVersion?: string; settings?: string } = {},
  ) => `---
lockfileVersion: '9.0'

importers:

  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.11.2
        version: 12.11.2

packages:

  pnpm@12.11.2:
    resolution: {integrity: sha512-pnpm}

snapshots:

  pnpm@12.11.2: {}

---
lockfileVersion: '9.0'

settings:
  autoInstallPeers: ${overrides.settings ?? "true"}

importers:

  .:
    devDependencies:
      typescript:
        specifier: ^6.0.0
        version: 6.0.3

  apps/agent:
    dependencies:
      '@openmapx/core':
        specifier: workspace:^
        version: link:../../packages/core
      fastify:
        specifier: ^5.0.0
        version: ${overrides.agentVersion ?? "5.1.0"}

  apps/web:
    dependencies:
      next:
        specifier: ^16.0.0
        version: ${overrides.webVersion ?? "16.0.0(react@19.0.0)"}

  packages/core:
    dependencies:
      zod:
        specifier: ^4.0.0
        version: 4.1.0
      string-width-cjs:
        specifier: npm:string-width@^4.2.3
        version: string-width@4.2.3

packages:

  fastify@5.1.0:
    resolution: {integrity: sha512-fastify510}

  fastify@5.2.0:
    resolution: {integrity: sha512-fastify520}

  next@16.0.0:
    resolution: {integrity: sha512-next}

  next@16.1.0:
    resolution: {integrity: sha512-next161}

  react@19.0.0:
    resolution: {integrity: sha512-react}

  string-width@4.2.3:
    resolution: {integrity: sha512-sw}

  typescript@6.0.3:
    resolution: {integrity: sha512-ts}

  zod@4.1.0:
    resolution: {integrity: sha512-zod}

  zod@4.2.0:
    resolution: {integrity: sha512-zod420}

snapshots:

  fastify@5.1.0: {}

  fastify@5.2.0: {}

  next@16.0.0(react@19.0.0):
    dependencies:
      react: 19.0.0

  next@16.1.0(react@19.0.0):
    dependencies:
      react: 19.0.0

  react@19.0.0: {}

  string-width@4.2.3: {}

  typescript@6.0.3: {}

  zod@4.1.0: {}

  zod@4.2.0: {}
`;
  const documents = (text: string) => parseAllDocuments(text).map((document) => document.toJS());
  const agent = (importer: string) => [".", "apps/agent"].includes(importer);

  it("ignores dependency changes in importers the image does not install", () => {
    const base = lockfileSubgraph(documents(lockfileText()), agent);
    expect(
      lockfileSubgraph(documents(lockfileText({ webVersion: "16.1.0(react@19.0.0)" })), agent),
    ).toBe(base);
  });

  it("changes when a dependency the image installs changes, directly or through a workspace link", () => {
    const base = lockfileSubgraph(documents(lockfileText()), agent);
    expect(lockfileSubgraph(documents(lockfileText({ agentVersion: "5.2.0" })), agent)).not.toBe(
      base,
    );
    // packages/core is not selected itself; the image reaches it through its link.
    const linked = lockfileText().replace("        version: 4.1.0\n", "        version: 4.2.0\n");
    expect(lockfileSubgraph(documents(linked), agent)).not.toBe(base);
    const missing = lockfileText().replace(
      "version: 4.1.0\n",
      "version: 4.1.0\n      extra:\n        specifier: ^1.0.0\n        version: 1.0.0\n",
    );
    expect(() => lockfileSubgraph(documents(missing), agent)).toThrow(
      "Missing snapshot extra@1.0.0",
    );
    expect(lockfileSubgraph(documents(lockfileText({ settings: "false" })), agent)).not.toBe(base);
  });

  it("falls back to the whole lockfile when it cannot follow an entry", () => {
    const tree = [
      { path: "apps/agent/src/index.ts", mode: "100644", oid: "1".repeat(40) },
      { path: "pnpm-lock.yaml", mode: "100644", oid: "2".repeat(40) },
    ];
    const target = { app: "agent", context: ".", dockerfile: "Dockerfile" };
    const readDockerfile = () =>
      "FROM scratch\nCOPY package.json pnpm-lock.yaml ./\nCOPY apps/agent/ /app\n";
    const fallbacks: string[] = [];
    const fingerprint = (text: string, oid = "2".repeat(40)) =>
      imageFingerprint({
        target,
        tree: tree.map((entry) => (entry.path === "pnpm-lock.yaml" ? { ...entry, oid } : entry)),
        readDockerfile,
        lockfile: { documents: documents(text) },
        onLockfileFallback: (app: string) => fallbacks.push(app),
      });
    const base = fingerprint(lockfileText());
    expect(fingerprint(lockfileText({ webVersion: "16.1.0(react@19.0.0)" }), "3".repeat(40))).toBe(
      base,
    );
    expect(fallbacks).toEqual([]);
    expect(fingerprint("lockfileVersion: '9.0'\n", "4".repeat(40))).not.toBe(base);
    expect(fallbacks).toEqual(["agent"]);
  });

  it("follows every snapshot of the repository's lockfile", () => {
    const text = readFileSync(resolve(import.meta.dirname, "../pnpm-lock.yaml"), "utf8");
    expect(() => lockfileSubgraph(documents(text), () => true)).not.toThrow();
  });
});

describe("bundled image fingerprints", () => {
  const dockerfile = [
    "FROM node AS base",
    "COPY package.json /tmp/package.json",
    "FROM base AS deps",
    "COPY package.json pnpm-lock.yaml ./",
    "COPY packages/lib/package.json packages/lib/",
    "COPY apps/runner/package.json apps/runner/",
    "RUN pnpm install --frozen-lockfile",
    "FROM deps AS bundle",
    "COPY packages/lib/ packages/lib/",
    "COPY apps/runner/ apps/runner/",
    "RUN node build.mjs",
    "FROM deps AS runtime-packages",
    "COPY scripts/copy-runtime-packages.mjs scripts/",
    "COPY --from=bundle /app/apps/runner/dist/runtime-packages.json /tmp/",
    "RUN node scripts/copy-runtime-packages.mjs /tmp/runtime-packages.json /app /runtime",
    "FROM base AS runner",
    "COPY --from=runtime-packages /runtime/node_modules ./node_modules",
    "COPY --from=bundle /app/apps/runner/dist ./dist",
    "COPY config/runtime.json ./",
  ].join("\n");
  const target = { app: "runner", context: ".", dockerfile: "apps/runner/Dockerfile" };
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ packageManager: "pnpm@12.11.2", scripts: { a: "1" } }),
    "packages/lib/package.json": JSON.stringify({
      name: "lib",
      version: "1.0.0",
      dependencies: { zod: "^4" },
    }),
    "apps/runner/package.json": JSON.stringify({ name: "runner", scripts: { start: "x" } }),
    "packages/lib/src/index.ts": "export const a = 1;",
    "apps/runner/src/index.ts": "console.log(1);",
    "config/runtime.json": "{}",
    "scripts/copy-runtime-packages.mjs": "copy();",
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  };
  const fingerprint = (overrides: Record<string, string> = {}, bundleDigest = "a".repeat(64)) => {
    const contents = { ...files, ...overrides };
    return imageFingerprint({
      target,
      tree: Object.entries(contents).map(([path, text]) => ({
        path,
        mode: "100644",
        oid: createHash("sha1").update(text).digest("hex"),
      })),
      readDockerfile: () => dockerfile,
      bundleDigest,
      readFile: readFrom(contents),
    });
  };

  it("follows the stages the runner is built from, without entering the bundle stage", () => {
    const { inputs, reachesReplaced } = stageInputs(dockerfile, ".", "bundle");
    expect(reachesReplaced).toBe(true);
    expect(inputs.sort()).toEqual(
      [
        "apps/runner/package.json",
        "config/runtime.json",
        "package.json",
        "packages/lib/package.json",
        "pnpm-lock.yaml",
        "scripts/copy-runtime-packages.mjs",
      ].sort(),
    );
    // From the bundle stage itself: what a partial checkout gives the bundler.
    expect(stageInputs(dockerfile, ".", undefined, "bundle").inputs.sort()).toEqual(
      [
        "apps/runner",
        "apps/runner/package.json",
        "package.json",
        "packages/lib",
        "packages/lib/package.json",
        "pnpm-lock.yaml",
      ].sort(),
    );
    expect(dockerStages(dockerfile).map((stage: { name?: string }) => stage.name)).toEqual([
      "base",
      "deps",
      "bundle",
      "runtime-packages",
      "runner",
    ]);
  });

  it("ignores source edits that leave the bundle unchanged and follows the bundle digest", () => {
    const base = fingerprint();
    expect(fingerprint({ "packages/lib/src/index.ts": "export const a = 2;" })).toBe(base);
    expect(fingerprint({ "apps/runner/src/index.ts": "console.log(2);" })).toBe(base);
    expect(fingerprint({}, "b".repeat(64))).not.toBe(base);
    expect(fingerprint({ "config/runtime.json": '{"changed":true}' })).not.toBe(base);
    expect(fingerprint({ "scripts/copy-runtime-packages.mjs": "copy(2);" })).not.toBe(base);
  });

  it("counts manifests and the lockfile only through the bundle digest", () => {
    const base = fingerprint();
    const manifest = (value: object) => JSON.stringify(value);
    // The packages the image keeps are named, by store directory, in the
    // bundle's runtime-packages.json, so dependency changes count through it.
    expect(
      fingerprint({
        "packages/lib/package.json": manifest({
          name: "lib",
          version: "1.0.0",
          dependencies: { zod: "^5" },
        }),
      }),
    ).toBe(base);
    expect(fingerprint({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\nsettings: {}\n" })).toBe(base);
    expect(
      fingerprint({
        "package.json": manifest({
          packageManager: "pnpm@12.11.2",
          scripts: { a: "2" },
          pnpm: { overrides: { zod: "4.0.0" } },
        }),
      }),
    ).toBe(base);
    // The base stage activates the pnpm the root manifest names.
    expect(
      fingerprint({
        "package.json": manifest({ packageManager: "pnpm@12.12.0", scripts: { a: "1" } }),
      }),
    ).not.toBe(base);
  });

  it("refuses a bundled image whose runner does not use a bundle stage", () => {
    expect(() =>
      imageFingerprint({
        target,
        tree: [],
        readDockerfile: () => "FROM node AS runner\nCOPY a ./\n",
        bundleDigest: "a".repeat(64),
        readFile: () => "",
      }),
    ).toThrow('no stage named "bundle"');
  });

  it("records the bundle digest for the release build, which checks it", () => {
    const root = resolve(import.meta.dirname, "..");
    const plan = createReleasePlan({
      ...options,
      tree: trackedTree(root),
      readDockerfile: (path: string) => readFileSync(resolve(root, path), "utf8"),
      bundleDigests: { "transitous-runner": "c".repeat(64) },
      readFile: (path: string) => readFileSync(resolve(root, path), "utf8"),
    });
    expect(plan.images.find((image) => image.app === "transitous-runner")).toMatchObject({
      bundleDigest: "c".repeat(64),
    });
    const workflow = readFileSync(resolve(root, ".github/workflows/docker.yml"), "utf8");
    expect(workflow).toContain(
      "format('EXPECTED_BUNDLE_DIGEST={0}', steps.selection.outputs.bundle_digest)",
    );
    expect(readFileSync(resolve(root, "apps/transitous-runner/Dockerfile"), "utf8")).toMatch(
      /ARG EXPECTED_BUNDLE_DIGEST=\nRUN node scripts\/build-runtime-bundles\.mjs transitous-runner --expect "\$EXPECTED_BUNDLE_DIGEST"/,
    );
  });
});

describe("production Docker context exclusions", () => {
  const readDockerfile = () => "FROM scratch\nCOPY packages/ /app/packages/\n";
  const candidate = { app: "api", context: ".", dockerfile: "apps/api/Dockerfile" };
  it("applies main's root policy when a Dockerfile-specific file does not exist", () => {
    const input = {
      ...options,
      target: candidate,
      readDockerfile,
      tree: [{ path: "packages/core/src/example.test.ts", mode: "100644", oid: "a".repeat(40) }],
      readFile: (path: string) => readFileSync(resolve(import.meta.dirname, "..", path), "utf8"),
    };
    const first = imageFingerprint(input);
    const [entry] = input.tree;
    if (!entry) throw new Error("the fixture tree is empty");
    expect(imageFingerprint({ ...input, tree: [{ ...entry, oid: "b".repeat(40) }] })).toBe(first);
  });
  it("does not build images for excluded test sources, but honors later reinclusions", () => {
    const input = {
      changedPaths: ["packages/core/src/example.test.ts"],
      readDockerfile,
      candidates: [candidate],
      readIgnoreFile: (path: string) => (path === ".dockerignore" ? "**/*.test.ts\n" : null),
    };
    expect(selectChangedTargets(input)).toEqual([]);
    expect(
      selectChangedTargets({
        ...input,
        readIgnoreFile: (path: string) =>
          path === ".dockerignore" ? "**/*.test.ts\n!packages/core/src/example.test.ts\n" : null,
      }),
    ).toEqual(["api"]);
    expect(
      selectChangedTargets({ ...input, changedPaths: ["packages/core/src/example.ts"] }),
    ).toEqual(["api"]);
    expect(selectChangedTargets({ ...input, changedPaths: [".dockerignore"] })).toEqual(["api"]);
    expect(selectChangedTargets({ ...input, readIgnoreFile: () => null })).toEqual(["api"]);
  });
  it("uses a Dockerfile-specific ignore policy before the root one", () => {
    expect(
      selectChangedTargets({
        changedPaths: ["packages/core/src/example.test.ts"],
        readDockerfile,
        candidates: [candidate],
        readIgnoreFile: (path: string) =>
          path === "apps/api/Dockerfile.dockerignore" ? "!**/*.test.ts\n" : "**/*.test.ts\n",
      }),
    ).toEqual(["api"]);
  });
});
