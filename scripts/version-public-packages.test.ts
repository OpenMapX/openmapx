import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkVersionTie } from "./api-report.mjs";
import { versionFileAllowed } from "./canonical-package-version.mjs";

const roots: string[] = [];
const script = resolve(import.meta.dirname, "version-public-packages.mjs");
const gate = resolve(import.meta.dirname, "check-release-information.mjs");
function fixture(dependent = false) {
  const cwd = mkdtempSync(join(tmpdir(), "openmapx-version-public-"));
  roots.push(cwd);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  const write = (path: string, data: unknown) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(
      join(cwd, path),
      typeof data === "string" ? data : `${JSON.stringify(data, null, 2)}\n`,
    );
  };
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      env,
      encoding: "utf8",
    }).trim();
  write("package.json", { name: "fixture", private: true, packageManager: "pnpm@12.11.2" });
  write("pnpm-workspace.yaml", 'packages:\n  - "packages/*"\n');
  write("pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters: {}\n");
  write(
    ".changeset/config.json",
    JSON.parse(readFileSync(resolve(import.meta.dirname, "../.changeset/config.json"), "utf8")),
  );
  write("scripts/public-packages.json", {
    schemaVersion: 1,
    packages: [
      {
        name: "@fixture/contracts",
        directory: "packages/contracts",
        bundleWorkspaceDependencies: false,
        versionedSchemas: "schemas",
      },
      { name: "@fixture/cli", directory: "packages/cli", bundleWorkspaceDependencies: false },
    ],
  });
  write("packages/contracts/package.json", { name: "@fixture/contracts", version: "0.1.0" });
  write("packages/contracts/schemas/value.json", {
    $id: "https://example.org/0.1.0/value.json",
    type: "object",
  });
  write("packages/cli/package.json", {
    name: "@fixture/cli",
    version: "0.1.0",
    ...(dependent ? { dependencies: { "@fixture/contracts": "workspace:~" } } : {}),
  });
  write("packages/private/package.json", {
    name: "@fixture/private",
    version: "0.1.0",
    private: true,
  });
  git("init", "--initial-branch=main");
  git("config", "user.name", "Version fixture");
  git("config", "user.email", "fixture@example.invalid");
  const commit = () => {
    git("add", ".");
    git("commit", "--allow-empty", "-qm", "test: fixture");
    return git("rev-parse", "HEAD");
  };
  commit();
  const note = (name = "@fixture/contracts", bump = "patch", slug = "release") =>
    write(
      `.changeset/${slug}.md`,
      `---\n"${name}": ${bump}\n---\nCorrect the consumer validation contract.\n`,
    );
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: "utf8", timeout: 60000 });
  return {
    cwd,
    write,
    git,
    commit,
    note,
    run,
    json: (path: string) => JSON.parse(readFileSync(join(cwd, path), "utf8")),
  };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
describe("installed canonical public version preparation", () => {
  it("leaves an empty queue entirely unchanged", () => {
    const f = fixture();
    const result = f.run();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(f.git("status", "--porcelain")).toBe("");
    expect(result.stdout).toMatch(/no pending/i);
  });
  it.each(["patch", "minor"])(
    "generates a real %s batch and schema identity accepted by required CI",
    (bump) => {
      const f = fixture();
      f.note("@fixture/contracts", bump);
      const base = f.commit();
      const result = f.run();
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const next = bump === "minor" ? "0.2.0" : "0.1.1";
      expect(f.json("packages/contracts/package.json").version).toBe(next);
      expect(f.json("packages/contracts/schemas/value.json").$id).toBe(
        `https://example.org/${next}/value.json`,
      );
      const head = f.commit();
      const check = spawnSync(
        process.execPath,
        [gate, "--cwd", f.cwd, "--base", base, "--head", head],
        { encoding: "utf8", timeout: 60000 },
      );
      expect(check.status, check.stdout + check.stderr).toBe(0);
    },
  );
  it("uses Changesets for multiple notes and required dependent releases", () => {
    const f = fixture(true);
    f.note("@fixture/contracts", "minor");
    f.note("@fixture/contracts", "patch", "another");
    f.commit();
    const result = f.run();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(f.json("packages/contracts/package.json").version).toBe("0.2.0");
    expect(f.json("packages/cli/package.json").version).toBe("0.1.1");
  });
  it.each(["@fixture/private", "@fixture/unknown"])(
    "rejects unqualified note %s before mutation",
    (name) => {
      const f = fixture();
      f.note(name);
      f.commit();
      const result = f.run();
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/unqualified/);
      expect(f.git("status", "--porcelain")).toBe("");
    },
  );
  it("rejects malformed notes before mutation", () => {
    const f = fixture();
    f.write(".changeset/bad.md", "not frontmatter");
    f.commit();
    const result = f.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/frontmatter/);
    expect(f.git("status", "--porcelain")).toBe("");
  });
  it("rejects noncanonical note filenames rather than treating their queue as empty", () => {
    const f = fixture();
    f.write(
      ".changeset/UPPER.md",
      '---\n"@fixture/contracts": patch\n---\nFix consumer behavior.\n',
    );
    f.commit();
    const result = f.run("--check");
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/filename/);
  });
  it("validates the queue without consuming it for the Action empty-queue guard", () => {
    const f = fixture();
    f.note();
    f.commit();
    const result = f.run("--check");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toMatch(/pending=1/);
    expect(f.git("status", "--porcelain")).toBe("");
  });
});

describe("SDK release boundary", () => {
  // Exercise the real four package manifests with the installed Changesets CLI.
  // Never run version in the source checkout or consume its pending notes.
  const source = (path: string) =>
    JSON.parse(readFileSync(resolve(import.meta.dirname, "..", path), "utf8"));
  const ledger = source("scripts/public-packages.json");
  const sdk = "packages/integration-sdk/package.json";
  const editorSchema = "packages/extension-contracts/schemas/artifact.json";
  const config = ".changeset/config.json";
  const privateInputs = [
    "air-quality",
    "core",
    "integration-framework",
    "mobility-core",
    "place-ids",
    "provider-kit",
  ];
  function replay(ignored: boolean, runtimeLink = false) {
    const f = fixture();
    f.write("scripts/public-packages.json", ledger);
    f.write(editorSchema, source(editorSchema));
    for (const { directory } of ledger.packages) {
      const file = `${directory}/package.json`;
      // Replaying the same transition must work after subsequent releases.
      f.write(file, { ...source(file), version: directory.endsWith("-sdk") ? "1.0.0" : "0.1.0" });
    }
    for (const name of privateInputs) {
      const file = `packages/${name}/package.json`;
      const { name: id, version, private: internal } = source(file);
      expect(internal).toBe(true);
      f.write(file, { name: id, version, private: internal });
    }
    if (!ignored) f.write(config, { ...source(config), ignore: [] });
    if (runtimeLink) {
      const backend = f.json(sdk);
      backend.dependencies["@openmapx/provider-kit"] = "workspace:^";
      delete backend.devDependencies["@openmapx/provider-kit"];
      f.write(sdk, backend);
    }
    f.note("@openmapx/extension-contracts", "minor");
    f.note("@openmapx/extension-cli", "patch", "cli");
    f.commit();
    return f;
  }
  it("rejects a remaining private runtime dependency after the ignore list is removed", () => {
    const f = replay(false, true);
    const result = f.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/provider-kit/);
  });
  it.each([true, false])(
    "preserves independent numbering with initial SDK ignores %s",
    (ignored) => {
      const f = replay(ignored);
      const result = f.run();
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(f.json("packages/extension-contracts/package.json").version).toBe("0.2.0");
      // Editor schema identifiers follow the protocol. A package version PR
      // must be unable to rewrite them.
      expect(f.json(editorSchema)).toEqual(source(editorSchema));
      expect(versionFileAllowed(ledger.packages, editorSchema)).toBeFalsy();
      expect(f.json("packages/extension-cli/package.json").version).toBe("0.1.1");
      for (const directory of ["integration-sdk", "web-sdk"]) {
        const file = `packages/${directory}/package.json`;
        expect(f.json(file).version).toBe(ignored ? "1.0.0" : "1.0.1");
        expect(
          checkVersionTie({ packageVersion: f.json(file).version, constant: "1.0" }),
        ).toBeNull();
        expect(f.json(file).dependencies["@openmapx/extension-contracts"]).toBe("workspace:^");
      }
      expect(f.git("diff", "--name-only", "--", "pnpm-lock.yaml", config)).toBe("");
    },
  );
});
