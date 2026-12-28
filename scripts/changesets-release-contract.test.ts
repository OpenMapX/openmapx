import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { stringify } from "yaml";

const gate = resolve(import.meta.dirname, "check-release-information.mjs");

type Entry = Record<string, unknown>;
type LockModel = {
  environment: Entry;
  project: {
    lockfileVersion: string;
    settings: Entry;
    overrides?: Record<string, string>;
    importers: Record<
      string,
      Record<string, Record<string, { specifier: string; version: string }>>
    >;
    packages: Record<string, Entry>;
    snapshots: Record<string, Entry>;
  };
};
const dep = (version: string, specifier = version) => ({ specifier, version });
const resolved = (...keys: string[]) =>
  Object.fromEntries(keys.map((key) => [key, { resolution: { integrity: `sha512-${key}` } }]));
/** A two-document pnpm v9 lockfile shaped like the repository's own. */
function lockModel(): LockModel {
  return {
    environment: {
      lockfileVersion: "9.0",
      importers: { ".": { packageManagerDependencies: { pnpm: dep("12.11.2") } } },
      packages: resolved("pnpm@12.11.2"),
      snapshots: { "pnpm@12.11.2": {} },
    },
    project: {
      lockfileVersion: "9.0",
      settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
      importers: {
        ".": { devDependencies: { rootonly: dep("1.0.0") } },
        "packages/lib": {
          dependencies: { zod: dep("4.0.0") },
          devDependencies: { tsup: dep("9.0.0(typescript@6.0.3)", "9.0.0") },
        },
        "packages/tool": {
          dependencies: { commander: dep("15.0.0") },
          devDependencies: { "@fixture/helper": dep("link:../helper", "workspace:*") },
        },
        "packages/helper": {
          dependencies: {
            client: dep("1.0.0"),
            undici: dep("8.0.0"),
            "wrap-cjs": dep("wrap@7.0.0", "npm:wrap@7.0.0"),
          },
          devDependencies: {
            "@fixture/fetch": dep("link:../fetch", "workspace:*"),
            peerlib: dep("1.0.0"),
            vitest: dep("5.0.0"),
          },
        },
        "packages/app": { dependencies: { react: dep("19.0.0") } },
        "packages/fetch": { dependencies: { fetchdep: dep("1.0.0") } },
      },
      packages: resolved(
        "ansi@1.0.0",
        "client@1.0.0",
        "commander@15.0.0",
        "fetchdep@1.0.0",
        "peerlib@1.0.0",
        "react@19.0.0",
        "rootonly@1.0.0",
        "tsup@9.0.0",
        "typescript@6.0.3",
        "undici@8.0.0",
        "vitest@5.0.0",
        "wrap@7.0.0",
        "zod@4.0.0",
      ),
      snapshots: {
        "ansi@1.0.0": {},
        // A pnpm override can link an installed package to a workspace package.
        "client@1.0.0": { dependencies: { "@fixture/fetch": "link:packages/fetch" } },
        "commander@15.0.0": {},
        "fetchdep@1.0.0": {},
        "peerlib@1.0.0": {},
        "react@19.0.0": {},
        "rootonly@1.0.0": {},
        "tsup@9.0.0(typescript@6.0.3)": { dependencies: { typescript: "6.0.3" } },
        "typescript@6.0.3": {},
        "undici@8.0.0": { dependencies: { ansi: "1.0.0" } },
        "vitest@5.0.0": {},
        "wrap@7.0.0": {},
        "zod@4.0.0": {},
      },
    },
  };
}
function lockfile(change: (model: LockModel) => void = () => {}) {
  const model = lockModel();
  change(model);
  return `---\n${stringify(model.environment)}\n---\n${stringify(model.project)}`;
}
/** Move one resolved package to a new version, keeping the lockfile internally consistent. */
function bump(model: LockModel, from: string, to: string) {
  const { packages, snapshots } = model.project;
  const snapshot = snapshots[from];
  if (!snapshot) throw new Error(`The fixture lockfile has no snapshot ${from}`);
  packages[to] = { resolution: { integrity: `sha512-${to}` } };
  delete packages[from];
  snapshots[to] = snapshot;
  delete snapshots[from];
}
/** One dependency group of a lockfile importer the fixture declares. */
function dependenciesOf(
  model: LockModel,
  importer: string,
  group: "dependencies" | "devDependencies",
) {
  const dependencies = model.project.importers[importer]?.[group];
  if (!dependencies) throw new Error(`The fixture lockfile has no ${group} for ${importer}`);
  return dependencies;
}
const workspaces: string[] = [];
const noRelease =
  "## Release and upgrade impact\n\nNo package release: Only the author verification tooling changes; installed artifacts are unchanged.\n";
const note = (name = "@fixture/lib") =>
  `---\n"${name}": patch\n---\nFix the consumer-facing validation result.\n`;
const fragment = (impacts = "migration") =>
  `---\nimpacts: [${impacts}]\n---\n## What changes\nThe database layout changes for stored observations.\n\n## Who is affected\nOperators upgrading an existing instance with stored data.\n\n## Required action\nRun the documented migration before restarting the API.\n`;

const baseManifests: Record<string, Record<string, unknown>> = {
  lib: { name: "@fixture/lib", version: "0.1.0" },
  tool: {
    name: "@fixture/tool",
    version: "0.1.0",
    files: ["dist", "templates"],
    devDependencies: { "@fixture/helper": "workspace:*" },
  },
  helper: {
    name: "@fixture/helper",
    version: "1.0.0",
    private: true,
    peerDependencies: { peerlib: "^1.0.0" },
    devDependencies: { "@fixture/fetch": "workspace:*" },
  },
  app: { name: "@fixture/app", version: "1.0.0", private: true },
  fetch: { name: "@fixture/fetch", version: "1.0.0", private: true },
};

function repo(cwd: string) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  const write = (path: string, contents: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), contents);
  };
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      env,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  return { write, git, env };
}

// Every candidate starts from the same commit. Copy the complete repository,
// including its private Git directory, so no test shares references or files.
let baseline: string;
let baselineHead: string;
beforeAll(() => {
  baseline = mkdtempSync(join(tmpdir(), "openmapx-release-baseline-"));
  const { write, git } = repo(baseline);
  write("package.json", '{"name":"fixture","private":true,"packageManager":"pnpm@12.11.2"}');
  write("pnpm-workspace.yaml", 'packages:\n  - "packages/*"\n');
  write("pnpm-lock.yaml", lockfile());
  write(
    "scripts/public-packages.json",
    JSON.stringify({
      schemaVersion: 1,
      packages: [
        { name: "@fixture/lib", directory: "packages/lib", bundleWorkspaceDependencies: false },
        { name: "@fixture/tool", directory: "packages/tool", bundleWorkspaceDependencies: true },
      ],
    }),
  );
  write(
    ".changeset/config.json",
    JSON.stringify({
      changelog: "@changesets/cli/changelog",
      format: false,
      commit: false,
      fixed: [],
      linked: [],
      access: "public",
      baseBranch: "main",
      updateInternalDependencies: "patch",
      privatePackages: { version: false, tag: false },
      ignore: [],
    }),
  );
  for (const [slug, manifest] of Object.entries(baseManifests)) {
    write(`packages/${slug}/package.json`, JSON.stringify(manifest));
    write(`packages/${slug}/src/index.ts`, "export const value = 0;\n");
    write(`packages/${slug}/src/value.test.ts`, "// test baseline\n");
  }
  git("init", "--initial-branch=main");
  git("config", "user.name", "Release fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("add", ".");
  git("commit", "-m", "test: baseline");
  baselineHead = git("rev-parse", "HEAD");
});
afterAll(() => {
  if (baseline) rmSync(baseline, { recursive: true, force: true });
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "openmapx-release-info-"));
  workspaces.push(cwd);
  cpSync(baseline, cwd, { recursive: true });
  const { write, git, env } = repo(cwd);
  let base = baselineHead;
  return {
    cwd,
    write,
    git,
    get base() {
      return base;
    },
    advanceBase() {
      base = git("rev-parse", "HEAD");
    },
    env,
    run(changes: Record<string, string | null>, body = "", author = "maintainer") {
      for (const [path, content] of Object.entries(changes)) {
        if (content === null) rmSync(join(cwd, path), { force: true });
        else write(path, content);
      }
      git("add", "--all");
      git("commit", "--allow-empty", "-m", "test: candidate");
      const head = git("rev-parse", "HEAD");
      write(
        "pr.json",
        JSON.stringify({ body, base: { sha: base }, head: { sha: head }, user: { login: author } }),
      );
      const result = spawnSync(
        process.execPath,
        [gate, "--cwd", cwd, "--base", base, "--head", head, "--pr-json", join(cwd, "pr.json")],
        { encoding: "utf8", env, timeout: 30000 },
      );
      if (result.error) throw result.error;
      return { status: result.status, output: result.stdout + result.stderr, head };
    },
  };
}
afterEach(() => {
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("conditional contribution release information", () => {
  it("accepts private-only maintenance without bookkeeping notes", () => {
    expect(fixture().run({ "packages/app/src/index.ts": "export const value = 1;" }).status).toBe(
      0,
    );
  });
  it.each(["maintainer", "dependabot[bot]"])(
    "requires public artifact coverage for %s",
    (author) => {
      const result = fixture().run(
        { "packages/lib/src/index.ts": "export const value = 1;" },
        "",
        author,
      );
      expect(result.status).toBe(1);
      expect(result.output).toContain("@fixture/lib");
    },
  );
  it("accepts an affected-package Changeset", () => {
    expect(
      fixture().run({
        "packages/lib/src/index.ts": "export const value = 1;",
        ".changeset/fix.md": note(),
      }).status,
    ).toBe(0);
  });
  it("accepts explicit non-release reasoning in the correct PR section", () => {
    expect(
      fixture().run({ "packages/lib/README.md": "Explain a development-only check." }, noRelease)
        .status,
    ).toBe(0);
  });
  it.each([
    "## Summary\nNo package release: Only test tooling changes and the artifacts stay the same.",
    `## Release and upgrade impact\n<!-- No package release: Only test tooling changes and the artifacts stay the same. -->`,
    `## Release and upgrade impact\n\n\`\`\`\nNo package release: Only test tooling changes and the artifacts stay the same.\n\`\`\``,
    "## Release and upgrade impact\nNo package release: N/A",
  ])("rejects hidden or unjustified reasoning: %s", (body) => {
    expect(
      fixture().run({ "packages/lib/src/index.ts": "export const value = 1;" }, body).status,
    ).toBe(1);
  });
  it("automatically accepts public tests-only edits", () => {
    expect(fixture().run({ "packages/lib/src/value.test.ts": "// new assertions" }).status).toBe(0);
  });
  it.each(["packages/lib/schemas/value.json", "packages/tool/templates/integration/README.md"])(
    "treats shipped files as artifact impact: %s",
    (path) => {
      expect(fixture().run({ [path]: "{}" }).status).toBe(1);
    },
  );
  it("tracks private source bundled into the public CLI", () => {
    const result = fixture().run({ "packages/helper/src/index.ts": "export const value = 1;" });
    expect(result.status).toBe(1);
    expect(result.output).toContain("@fixture/tool");
  });
  it("requires coverage for package runtime dependency changes", () => {
    expect(
      fixture().run({
        "packages/lib/package.json":
          '{"name":"@fixture/lib","version":"0.1.0","dependencies":{"zod":"4.0.0"}}',
      }).status,
    ).toBe(1);
  });
  it("does not lose the old path of renamed source", () => {
    expect(
      fixture().run({
        "packages/lib/src/index.ts": null,
        "archive/index.ts": "export const value = 0;",
      }).status,
    ).toBe(1);
  });
  it("requires both public packages for an unclassified lockfile change", () => {
    const result = fixture().run({
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters: {changed: {}}\n",
      ".changeset/fix.md": note(),
    });
    expect(result.status).toBe(1);
    expect(result.output).toContain("@fixture/tool");
  });
  it.each([
    "---\n---\n",
    "---\n{}\n---\nEmpty bookkeeping.\n",
    '---\n"@fixture/lib": bananas\n---\nInvalid bump.\n',
    note("@fixture/app"),
    '---\n"@fixture/lib": patch\n"@fixture/lib": minor\n---\nDuplicate key.\n',
    '---\n"@fixture/lib": patch\n---\n',
  ])("rejects malformed, empty or unqualified notes: %s", (contents) => {
    expect(fixture().run({ ".changeset/bad.md": contents }).status).toBe(1);
  });
  it("does not let an unrelated note cover a public edit", () => {
    expect(
      fixture().run({
        "packages/lib/src/index.ts": "export const value=1;",
        ".changeset/tool.md": note("@fixture/tool"),
      }).status,
    ).toBe(1);
  });
  it("does not let a pre-existing note cover a new edit", () => {
    const f = fixture();
    f.write(".changeset/old.md", note());
    f.git("add", ".");
    f.git("commit", "-m", "test: existing note");
    f.advanceBase();
    expect(f.run({ "packages/lib/src/index.ts": "export const value=1;" }).status).toBe(1);
  });
});

describe("dependency-only changes judged by resolved dependency trees", () => {
  const manifest = (slug: string, extra: Record<string, unknown>) =>
    JSON.stringify({ ...baseManifests[slug], ...extra });
  const failing = (output: string) =>
    ["@fixture/lib", "@fixture/tool"].filter((name) =>
      output.includes(`${name}: delivered artifact may change`),
    );

  it("passes a lockfile bump outside every closure, resolving aliases and peer suffixes", () => {
    const result = fixture().run({
      "pnpm-lock.yaml": lockfile((model) => {
        bump(model, "react@19.0.0", "react@19.1.0");
        dependenciesOf(model, "packages/app", "dependencies").react = dep("19.1.0");
        bump(model, "rootonly@1.0.0", "rootonly@2.0.0");
        dependenciesOf(model, ".", "devDependencies").rootonly = dep("2.0.0");
      }),
    });
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("Affected public artifacts: none.");
    expect(result.output).toContain("@fixture/lib: resolved dependency tree unchanged");
    expect(result.output).toContain("@fixture/tool: resolved dependency tree unchanged");
  });
  it("flags a package whose own production dependency moves", () => {
    const result = fixture().run({
      "pnpm-lock.yaml": lockfile((model) => {
        bump(model, "zod@4.0.0", "zod@4.1.0");
        dependenciesOf(model, "packages/lib", "dependencies").zod = dep("4.1.0");
      }),
    });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/lib"]);
    expect(result.output).toContain("@fixture/lib: resolved dependency tree changed");
  });
  it("flags a package whose build devDependency resolves a different peer", () => {
    const result = fixture().run({
      "pnpm-lock.yaml": lockfile((model) => {
        const { snapshots } = model.project;
        bump(model, "typescript@6.0.3", "typescript@6.0.4");
        delete snapshots["tsup@9.0.0(typescript@6.0.3)"];
        snapshots["tsup@9.0.0(typescript@6.0.4)"] = { dependencies: { typescript: "6.0.4" } };
        dependenciesOf(model, "packages/lib", "devDependencies").tsup = dep(
          "9.0.0(typescript@6.0.4)",
          "9.0.0",
        );
      }),
    });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/lib"]);
  });
  it("flags a bundling package when a linked workspace production dependency moves transitively", () => {
    const result = fixture().run({
      "pnpm-lock.yaml": lockfile((model) => {
        bump(model, "ansi@1.0.0", "ansi@1.0.1");
        model.project.snapshots["undici@8.0.0"] = { dependencies: { ansi: "1.0.1" } };
      }),
    });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/tool"]);
  });
  it("follows an aliased dependency to the snapshot it names", () => {
    const result = fixture().run({
      "pnpm-lock.yaml": lockfile((model) => {
        bump(model, "wrap@7.0.0", "wrap@7.1.0");
        dependenciesOf(model, "packages/helper", "dependencies")["wrap-cjs"] = dep(
          "wrap@7.1.0",
          "npm:wrap@7.1.0",
        );
      }),
    });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/tool"]);
  });
  it("follows a linked workspace package's devDependency that provides its peer", () => {
    const result = fixture().run({
      "pnpm-lock.yaml": lockfile((model) => {
        bump(model, "peerlib@1.0.0", "peerlib@1.1.0");
        dependenciesOf(model, "packages/helper", "devDependencies").peerlib = dep("1.1.0");
      }),
    });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/tool"]);
  });
  it("fails closed when a linked workspace manifest cannot be read", () => {
    const result = fixture().run({
      "packages/fetch/package.json": null,
      "pnpm-lock.yaml": lockfile((model) => {
        bump(model, "react@19.0.0", "react@19.1.0");
        dependenciesOf(model, "packages/app", "dependencies").react = dep("19.1.0");
      }),
    });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/tool"]);
    expect(result.output).toContain(
      "@fixture/tool: resolved dependency tree unknown (packages/fetch/package.json",
    );
  });
  it("ignores a linked workspace package's devDependency", () => {
    const result = fixture().run({
      "pnpm-lock.yaml": lockfile((model) => {
        bump(model, "vitest@5.0.0", "vitest@5.1.0");
        dependenciesOf(model, "packages/helper", "devDependencies").vitest = dep("5.1.0");
      }),
    });
    expect(result.status, result.output).toBe(0);
  });
  it.each([
    [
      "settings",
      (model: LockModel) => {
        model.project.settings.autoInstallPeers = false;
      },
    ],
    [
      "overrides",
      (model: LockModel) => {
        model.project.overrides = { rootonly: "2.0.0" };
      },
    ],
    [
      "package-manager document",
      (model: LockModel) => {
        model.environment.lockfileVersion = "9.1";
      },
    ],
  ] as [string, (model: LockModel) => void][])(
    "flags every public package for a lockfile-wide %s change",
    (_name, change) => {
      const result = fixture().run({ "pnpm-lock.yaml": lockfile(change) });
      expect(result.status).toBe(1);
      expect(failing(result.output)).toEqual(["@fixture/lib", "@fixture/tool"]);
    },
  );
  it.each([
    ["unparsable YAML", "importers: [\n"],
    ["a missing project document", "lockfileVersion: '9.0'\n"],
    [
      "a missing snapshot",
      lockfile((model) => {
        delete model.project.snapshots["undici@8.0.0"];
        delete model.project.snapshots["zod@4.0.0"];
      }),
    ],
    [
      "a link outside the workspace",
      lockfile((model) => {
        dependenciesOf(model, "packages/lib", "dependencies").zod = dep("link:../../outside");
        dependenciesOf(model, "packages/tool", "dependencies").commander =
          dep("link:../../outside");
      }),
    ],
    [
      "a snapshot without its package entry",
      lockfile((model) => {
        delete model.project.packages["undici@8.0.0"];
        delete model.project.packages["zod@4.0.0"];
      }),
    ],
    ["more than two documents", `${lockfile()}\n---\nlockfileVersion: '9.0'\n`],
    [
      "a malformed package-manager document",
      lockfile((model) => {
        model.environment.importers = { ".": {}, "packages/lib": {} };
      }),
    ],
    ["a deleted lockfile", null],
  ] as [string, string | null][])("fails closed on %s", (_name, contents) => {
    const result = fixture().run({ "pnpm-lock.yaml": contents });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/lib", "@fixture/tool"]);
  });
  it("fails closed on YAML aliases", () => {
    const aliased = lockfile()
      .replace("\n  ansi@1.0.0: {}\n", "\n  ansi@1.0.0: &empty {}\n")
      .replace("\n  fetchdep@1.0.0: {}\n", "\n  fetchdep@1.0.0: *empty\n");
    expect(aliased).toContain("ansi@1.0.0: &empty {}");
    expect(aliased).toContain("fetchdep@1.0.0: *empty");
    const result = fixture().run({ "pnpm-lock.yaml": aliased });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/lib", "@fixture/tool"]);
    expect(result.output).toContain(
      "resolved dependency tree unknown (Alias resolution is disabled",
    );
  });
  it("fails closed on an added lockfile", () => {
    const f = fixture();
    f.git("rm", "-q", "pnpm-lock.yaml");
    f.git("commit", "-m", "test: no lockfile");
    f.advanceBase();
    const result = f.run({ "pnpm-lock.yaml": lockfile() });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/lib", "@fixture/tool"]);
  });
  it("follows a snapshot-level link into the linked workspace package", () => {
    const result = fixture().run({
      "pnpm-lock.yaml": lockfile((model) => {
        bump(model, "fetchdep@1.0.0", "fetchdep@1.1.0");
        dependenciesOf(model, "packages/fetch", "dependencies").fetchdep = dep("1.1.0");
      }),
    });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/tool"]);
  });
  it("fails closed when the tree links a workspace package outside the source directories", () => {
    const result = fixture().run({
      "pnpm-lock.yaml": lockfile((model) => {
        model.project.snapshots["client@1.0.0"] = {
          dependencies: { "@fixture/app": "link:packages/app" },
        };
      }),
    });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/tool"]);
    expect(result.output).toContain("outside its source directories: packages/app");
  });
  it("flags a resolution change at the same version", () => {
    const result = fixture().run({
      "pnpm-lock.yaml": lockfile((model) => {
        model.project.packages["zod@4.0.0"] = { resolution: { integrity: "sha512-other" } };
      }),
    });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/lib"]);
  });
  it("keeps the path rule for a nested manifest without a lockfile importer", () => {
    const f = fixture();
    const nested = "packages/helper/strings/package.json";
    f.write(nested, '{"type":"module"}');
    f.git("add", ".");
    f.git("commit", "-m", "test: nested manifest");
    f.advanceBase();
    const result = f.run({ [nested]: '{"type":"module","dependencies":{"zod":"4.1.0"}}' });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/tool"]);
  });
  it("keeps the path rule for a manifest that is not a regular file", () => {
    const f = fixture();
    const linked = "packages/helper/linked/package.json";
    mkdirSync(join(f.cwd, dirname(linked)), { recursive: true });
    symlinkSync("../package.json", join(f.cwd, linked));
    f.git("add", ".");
    f.git("commit", "-m", "test: symlinked manifest");
    f.advanceBase();
    unlinkSync(join(f.cwd, linked));
    symlinkSync("../src/index.ts", join(f.cwd, linked));
    const result = f.run({});
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/tool"]);
  });
  it("defers a root manifest dependency-only change to the lockfile", () => {
    const result = fixture().run({
      "package.json":
        '{"name":"fixture","private":true,"packageManager":"pnpm@12.11.2","devDependencies":{"rootonly":"2.0.0"}}',
      "pnpm-lock.yaml": lockfile((model) => {
        bump(model, "rootonly@1.0.0", "rootonly@2.0.0");
        dependenciesOf(model, ".", "devDependencies").rootonly = dep("2.0.0");
      }),
    });
    expect(result.status, result.output).toBe(0);
  });
  it.each([
    '{"name":"fixture","private":true,"packageManager":"pnpm@12.11.2","scripts":{"build":"turbo build"}}',
    '{"name":"fixture","private":true,"packageManager":"pnpm@12.12.0"}',
  ])("keeps other root manifest changes global: %s", (contents) => {
    const result = fixture().run({ "package.json": contents });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/lib", "@fixture/tool"]);
  });
  it("defers a bundled workspace manifest dependency-only change to the closure", () => {
    const quiet = fixture().run({
      "packages/helper/package.json": manifest("helper", {
        devDependencies: { "@fixture/fetch": "workspace:*", vitest: "5.1.0" },
      }),
      "pnpm-lock.yaml": lockfile((model) => {
        bump(model, "vitest@5.0.0", "vitest@5.1.0");
        dependenciesOf(model, "packages/helper", "devDependencies").vitest = dep("5.1.0");
      }),
    });
    expect(quiet.status, quiet.output).toBe(0);
    const reached = fixture().run({
      "packages/helper/package.json": manifest("helper", { dependencies: { undici: "8.1.0" } }),
      "pnpm-lock.yaml": lockfile((model) => {
        bump(model, "undici@8.0.0", "undici@8.1.0");
        dependenciesOf(model, "packages/helper", "dependencies").undici = dep("8.1.0");
      }),
    });
    expect(reached.status).toBe(1);
    expect(failing(reached.output)).toEqual(["@fixture/tool"]);
  });
  it("keeps the path rule for other bundled workspace manifest changes", () => {
    const result = fixture().run({
      "packages/helper/package.json": manifest("helper", { scripts: { build: "tsup" } }),
    });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/tool"]);
  });
  it("keeps the path rule for a shipped template manifest", () => {
    const f = fixture();
    const template = "packages/tool/templates/integration/package.json";
    f.write(template, '{"name":"template","dependencies":{"zod":"4.0.0"}}');
    f.git("add", ".");
    f.git("commit", "-m", "test: template manifest");
    f.advanceBase();
    const result = f.run({ [template]: '{"name":"template","dependencies":{"zod":"4.1.0"}}' });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/tool"]);
  });
  it("keeps the path rule for a public package's own shipped manifest", () => {
    const result = fixture().run({
      "packages/lib/package.json": manifest("lib", { devDependencies: { tsup: "9.0.0" } }),
    });
    expect(result.status).toBe(1);
    expect(failing(result.output)).toEqual(["@fixture/lib"]);
  });
});

describe("important product fragments", () => {
  const body = "## Release and upgrade impact\n\nProduct impact: migration\n";
  it("protects pending fragments until release, rename or explicit reconciliation", () => {
    const f = fixture();
    const path = "release-notes/change.md";
    const page = "docs/docs/releases/0.1.0-alpha.1.md";
    f.write(path, fragment());
    f.write(
      "scripts/product-release.json",
      JSON.stringify({ version: "0.1.0-alpha.1", notesPath: page }),
    );
    f.git("add", ".");
    f.git("commit", "-m", "test: pending fragment");
    f.advanceBase();
    const removed = f.run({ [path]: null }, noRelease);
    expect(removed.output).toContain(path);
    expect(removed.status).toBe(1);
    expect(f.run({ "release-notes/new.md": fragment("security") }).status).toBe(1);
    expect(
      f.run({ "release-notes/new.md": fragment() }, `${noRelease}Product impact: none`).status,
    ).toBe(0);
    expect(
      f.run(
        { "release-notes/new.md": null },
        `${noRelease}Reconcile fragment: ${path} duplicate of the instructions in the storage migration note`,
      ).status,
    ).toBe(0);
    expect(f.run({ [page]: fragment() }).status).toBe(0);
  });

  it("does not require a fragment for ordinary product work", () => {
    expect(fixture().run({ "apps/api/src/value.ts": "// product fix" }).status).toBe(0);
  });
  it("requires a committed fragment for a declared important impact", () => {
    expect(fixture().run({ "apps/api/src/value.ts": "// migration" }, body).status).toBe(1);
  });
  it("requires all declared categories", () => {
    expect(
      fixture().run(
        { "release-notes/change.md": fragment() },
        body.replace("migration", "migration, security"),
      ).status,
    ).toBe(1);
  });
  it("accepts a product migration fragment independently of package notes", () => {
    expect(
      fixture().run(
        { "apps/api/src/value.ts": "// migration", "release-notes/change.md": fragment() },
        body,
      ).status,
    ).toBe(0);
  });
  it("automatically requires migration information for database SQL changes", () => {
    expect(
      fixture().run({
        "apps/api/src/db/migrations/0099_change.sql": "ALTER TABLE example ADD COLUMN value text;",
      }).status,
    ).toBe(1);
  });
  it("requires a breaking fragment for a breaking SDK API report change only", () => {
    const path = "packages/integration-sdk/api-report.json";
    const report = (members: Record<string, { signature: string }>) =>
      JSON.stringify({
        schemaVersion: 1,
        package: "@fixture/sdk",
        governedBy: "platform",
        version: "1.0",
        frozen: false,
        entries: { ".": { Ctx: { kind: "interface", signature: "", members } } },
        referenced: {},
      });
    const f = fixture();
    f.write(path, report({ id: { signature: "string" } }));
    f.git("add", ".");
    f.git("commit", "-m", "test: SDK report");
    f.advanceBase();
    expect(
      f.run({ [path]: report({ id: { signature: "string" }, "label?": { signature: "string" } }) })
        .status,
    ).toBe(0);
    f.advanceBase();
    const removed = f.run({ [path]: report({ "label?": { signature: "string" } }) });
    expect(removed.status).toBe(1);
    expect(removed.output).toContain("@fixture/sdk . Ctx.id was removed.");
    expect(removed.output).toContain("impacts: [breaking]");
    expect(
      f.run(
        { "release-notes/sdk-change.md": fragment("breaking") },
        "## Release and upgrade impact\n\nProduct impact: breaking\n",
      ).status,
    ).toBe(0);
  }, 60_000);
  it("requires both audiences' notes on a mixed change", () => {
    expect(
      fixture().run(
        {
          "packages/lib/src/index.ts": "export const value=1;",
          "release-notes/change.md": fragment(),
        },
        body,
      ).status,
    ).toBe(1);
  });
  it.each([
    fragment().replace("## Required action", "## Other"),
    fragment().replace("migration", "unknown"),
    fragment().replace("Run the documented migration before restarting the API.", "TODO"),
  ])("rejects an incomplete fragment", (contents) => {
    expect(fixture().run({ "release-notes/change.md": contents }, body).status).toBe(1);
  });
  it("rejects PR metadata for a different head", () => {
    const f = fixture();
    const result = f.run({});
    f.write("pr.json", JSON.stringify({ head: { sha: "a".repeat(40) }, body: noRelease }));
    const rerun = spawnSync(
      process.execPath,
      [
        gate,
        "--cwd",
        f.cwd,
        "--base",
        f.base,
        "--head",
        result.head,
        "--pr-json",
        join(f.cwd, "pr.json"),
      ],
      { encoding: "utf8" },
    );
    expect(rerun.status).toBe(1);
    expect(rerun.stderr).toContain("head");
  });
});

const changesetCli = createRequire(import.meta.url).resolve("@changesets/cli/bin.js");
function versionCandidate() {
  const f = fixture();
  f.write(".changeset/release.md", note());
  f.git("add", ".");
  f.git("commit", "-m", "test: pending public release");
  f.advanceBase();
  const version = spawnSync(process.execPath, [changesetCli, "version"], {
    cwd: f.cwd,
    env: f.env,
    encoding: "utf8",
    timeout: 20000,
  });
  expect(version.status, version.stdout + version.stderr).toBe(0);
  return f;
}
describe("canonical generated package versions", () => {
  const body = "## Release and upgrade impact\n\nPackage release: version\n";
  it("accepts the real Changesets transformation without another note", () => {
    const result = versionCandidate().run({}, body);
    expect(result.status, result.output).toBe(0);
  });
  it("recognizes a real version delta without relying on PR identity", () => {
    const result = versionCandidate().run({}, "", "arbitrary-author");
    expect(result.status, result.output).toBe(0);
  });
  it.each([
    [
      "forged version",
      { "packages/lib/package.json": '{"name":"@fixture/lib","version":"0.9.0"}' },
    ],
    ["changed changelog", { "packages/lib/CHANGELOG.md": "# Invented release history" }],
    ["source tampering", { "packages/lib/src/index.ts": "export const value=999;" }],
    ["configuration tampering", { ".changeset/config.json": "{}" }],
    ["new lockfile", { "pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters: {forged: {}}\n" }],
  ] as [string, Record<string, string>][])("rejects %s", (_name, changes) => {
    const result = versionCandidate().run(changes, body);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/canonical/i);
  });
  it("rejects a version label with no actual version batch", () => {
    expect(fixture().run({}, body).status).toBe(1);
  });
  it("cannot hide a forged manifest version behind a non-release reason", () => {
    expect(
      fixture().run(
        { "packages/lib/package.json": '{"name":"@fixture/lib","version":"0.9.0"}' },
        noRelease,
      ).status,
    ).toBe(1);
  });
  it("blocks the unreconciled legacy queue before a version operation", () => {
    const f = fixture();
    f.write(".changeset/legacy.md", note("@fixture/app"));
    f.git("add", ".");
    f.git("commit", "-m", "test: legacy mixed queue");
    f.advanceBase();
    const result = f.run({}, body);
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/qualified|baseline/i);
  });
});

describe("versioned schema identities", () => {
  function candidate(update = true, tamper = false) {
    const f = fixture();
    const config = JSON.parse(readFileSync(join(f.cwd, "scripts/public-packages.json"), "utf8"));
    config.packages[0].versionedSchemas = "schemas";
    f.write("scripts/public-packages.json", JSON.stringify(config));
    f.write(
      "packages/lib/schemas/value.json",
      `${JSON.stringify({ $id: "https://example.org/0.1.0/value.json", type: "object" }, null, 2)}\n`,
    );
    f.write(".changeset/release.md", note());
    f.git("add", ".");
    f.git("commit", "-m", "test: pending schema package");
    f.advanceBase();
    const version = spawnSync(process.execPath, [changesetCli, "version"], {
      cwd: f.cwd,
      env: f.env,
      encoding: "utf8",
      timeout: 20000,
    });
    expect(version.status, version.stdout + version.stderr).toBe(0);
    if (update)
      f.write(
        "packages/lib/schemas/value.json",
        `${JSON.stringify({ $id: "https://example.org/0.1.1/value.json", type: tamper ? "string" : "object" }, null, 2)}\n`,
      );
    return f.run({}, "## Release and upgrade impact\nPackage release: version\n");
  }
  it("accepts exact schema id regeneration alongside the version bump", () => {
    const result = candidate();
    expect(result.status, result.output).toBe(0);
  });
  it("rejects stale schema ids", () => expect(candidate(false).status).toBe(1));
  it("rejects schema structure changes disguised as version regeneration", () =>
    expect(candidate(true, true).status).toBe(1));
});

describe("review regressions: metadata and artifact boundaries", () => {
  it.each([
    "## Release and upgrade impact\n<!--\nNo package release: Only development tooling changes; shipped behavior stays unchanged.",
    "## Release and upgrade impact\n```text\nNo package release: Only development tooling changes; shipped behavior stays unchanged.",
    "## Release and upgrade impact\n~~~text\nNo package release: Only development tooling changes; shipped behavior stays unchanged.\n~~~~",
    `${noRelease}\n## Release and upgrade impact\nProduct impact: security\n`,
  ])("rejects hidden examples and conflicting repeated sections", (body) => {
    const result = fixture().run({ "packages/lib/src/index.ts": "export const value=1;" }, body);
    expect(result.status, result.output).toBe(1);
  });
  it.each(["example.test.ts", "__tests__/example.ts"])(
    "does not exempt shipped template %s",
    (file) => {
      const result = fixture().run({
        [`packages/tool/templates/integration/${file}`]: "export const value=1;",
      });
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain("@fixture/tool");
    },
  );
  it("rejects a same-head stale base after retargeting and evaluates the current diff", () => {
    const f = fixture();
    const earlier = f.base;
    f.write("packages/lib/src/index.ts", "export const value=1;");
    f.git("add", ".");
    f.git("commit", "-m", "test: prior base change");
    f.advanceBase();
    const result = f.run({ "packages/app/src/index.ts": "export const value=2;" });
    expect(result.status, result.output).toBe(0);
    f.write(
      "pr.json",
      JSON.stringify({ head: { sha: result.head }, base: { sha: earlier }, body: "" }),
    );
    const run = (base: string) =>
      spawnSync(
        process.execPath,
        [
          gate,
          "--cwd",
          f.cwd,
          "--base",
          base,
          "--head",
          result.head,
          "--pr-json",
          join(f.cwd, "pr.json"),
        ],
        { encoding: "utf8", env: f.env },
      );
    const stale = run(f.base);
    expect(stale.status, stale.stdout + stale.stderr).toBe(1);
    expect(stale.stderr).toMatch(/base/i);
    const current = run(earlier);
    expect(current.status).toBe(1);
    expect(current.stderr).toContain("@fixture/lib");
  });
  it("cannot hide new important product declarations in a canonical version batch", () => {
    const result = versionCandidate().run(
      {},
      "## Release and upgrade impact\nPackage release: version\nProduct impact: security, operator-action\n",
    );
    expect(result.status, result.output).toBe(1);
    expect(result.output).toMatch(/product|fragment/i);
  });
});
