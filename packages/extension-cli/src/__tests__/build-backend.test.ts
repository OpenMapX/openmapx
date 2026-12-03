import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { EOL, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { assertBundleImports } from "../../../../apps/api/src/integration-bundle-imports.js";
import { undeclaredBundledPackages } from "../build/backend.js";
import { runBuild } from "../commands/build.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "openmapx-build-backend-"));
  tempDirs.push(dir);
  return dir;
}

function project(files: Record<string, string>): string {
  const dir = createTempDir();
  const manifest = {
    id: "demo",
    version: "1.0.0",
    platform: "1.0",
    author: "Test Author",
    license: "MIT",
    documentation: "https://example.com/docs",
    domains: ["knowledge"],
    quality: "community",
    backend: { entry: "dist/backend/index.mjs" },
    frontend: { mapLayer: false, legend: false },
    dataSources: [],
  };
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const [relPath, contents] of Object.entries(files)) {
    const fullPath = join(dir, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, contents);
  }
  return dir;
}

function patchManifest(source: string, fn: (manifest: Record<string, unknown>) => void): void {
  const manifestPath = join(source, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  fn(manifest);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("build backend", () => {
  it("writes one ESM file that leaves only the SDK, zod and built-ins external", async () => {
    const source = project({
      "src/backend/index.ts": `
      import { fetchJson } from "@openmapx/integration-sdk/http";
      import { z } from "zod/v4";
      import { readFileSync } from "node:fs";
      import { double } from "tiny-dep";
      export function setup(ctx: unknown) { return [fetchJson, z, readFileSync, double(2), ctx]; }`,
      "node_modules/tiny-dep/package.json":
        '{"name":"tiny-dep","version":"1.0.0","main":"index.js"}',
      "node_modules/tiny-dep/index.js":
        'const os = require("node:os"); exports.double = (n) => n * 2 + os.EOL.length * 0;',
    });
    const report = (await runBuild({ source })).backend;
    expect(report).toBeDefined();
    if (!report) return;
    const text = readFileSync(join(source, "dist/backend/index.mjs"), "utf8");
    expect(readdirSync(join(source, "dist/backend"))).toEqual(["index.mjs"]);
    expect(text).toContain('from "@openmapx/integration-sdk/http"');
    expect(text).toContain('from "zod/v4"');
    expect(text).not.toContain('from "tiny-dep"');
    expect(report.bundledPackages).toEqual(["tiny-dep"]);
    expect(report.sha256).toBe(createHash("sha256").update(text).digest("hex"));
    expect(() => assertBundleImports(Buffer.from(text), report.sha256)).not.toThrow();
  });

  it("loads a bundled CommonJS dependency that requires a Node built-in", async () => {
    const source = project({
      "src/backend/index.ts":
        'import { eol } from "cjs-dep"; export function setup() { return eol; }',
      "node_modules/cjs-dep/package.json": '{"name":"cjs-dep","version":"1.0.0","main":"index.js"}',
      "node_modules/cjs-dep/index.js": 'exports.eol = require("node:os").EOL;',
    });
    await runBuild({ source });
    const module = (await import(pathToFileURL(join(source, "dist/backend/index.mjs")).href)) as {
      setup: () => string;
    };
    expect(module.setup()).toBe(EOL);
  });

  it.each([
    ["alone", ""],
    ["beside a CommonJS dependency", 'import { eol } from "cjs-dep"; void eol;'],
  ])("loads a bundled ES module that declares its own require, %s", async (_name, extra) => {
    const source = project({
      "src/backend/index.ts": `import { separator } from "own-require"; ${extra} export function setup() { return separator; }`,
      "node_modules/own-require/package.json":
        '{"name":"own-require","version":"1.0.0","type":"module","main":"index.js"}',
      "node_modules/own-require/index.js":
        'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); export const separator = require("node:path").sep;',
      "node_modules/cjs-dep/package.json": '{"name":"cjs-dep","version":"1.0.0","main":"index.js"}',
      "node_modules/cjs-dep/index.js": 'exports.eol = require("node:os").EOL;',
    });
    await runBuild({ source });
    const module = (await import(pathToFileURL(join(source, "dist/backend/index.mjs")).href)) as {
      setup: () => string;
    };
    expect(module.setup()).toBe(sep);
  });

  it("produces identical bytes on a second build", async () => {
    const source = project({ "src/backend/index.ts": "export function setup() {}" });
    const first = (await runBuild({ source })).backend?.sha256;
    expect(first).toBeDefined();
    expect((await runBuild({ source })).backend?.sha256).toBe(first);
  });

  it.each([
    [
      "no setup export",
      { "src/backend/index.ts": "export const x = 1;" },
      /must export a function named setup/,
    ],
    [
      "an unresolvable package",
      { "src/backend/index.ts": 'import "not-installed"; export function setup() {}' },
      /Could not resolve "not-installed"/,
    ],
    [
      "a runtime URL import",
      {
        "src/backend/index.ts":
          'export async function setup() { return import("https://example.com/pkg.js"); }',
      },
      /The bundle still imports "https:\/\/example.com\/pkg.js"/,
    ],
    [
      "invalid regular expression syntax",
      { "src/backend/index.ts": "export function setup() { return /(?<x>a)(?<x>b)/; }" },
      /failed syntax check/,
    ],
    [
      "a declared entry without source",
      {},
      /declares backend\.entry but .*src\/backend\/index\.ts does not exist/,
    ],
    [
      "a bundled package listed in devDependencies",
      {
        "src/backend/index.ts":
          'import { double } from "tiny-dep"; export function setup() { return double(1); }',
        "package.json": '{"name":"p","devDependencies":{"tiny-dep":"1.0.0"}}',
        "node_modules/tiny-dep/package.json":
          '{"name":"tiny-dep","version":"1.0.0","main":"index.js"}',
        "node_modules/tiny-dep/index.js": "exports.double = (n) => n * 2;",
      },
      /tiny-dep is bundled but listed in devDependencies/,
    ],
  ])("fails on %s", async (_name, files, message) => {
    await expect(runBuild({ source: project(files) })).rejects.toThrow(message);
  });

  it("fails when source exists and the manifest declares no entry", async () => {
    const source = project({ "src/backend/index.ts": "export function setup() {}" });
    patchManifest(source, (m) => delete m.backend);
    await expect(runBuild({ source })).rejects.toThrow(/does not declare "backend"/);
  });

  it("fails when manifest declares neither backend.entry nor frontend.entry", async () => {
    const source = project({});
    patchManifest(source, (m) => delete m.backend);
    await expect(runBuild({ source })).rejects.toThrow(
      /Nothing to build: manifest\.json declares neither backend\.entry nor frontend\.entry\./,
    );
  });

  it("fails when manifest declares a non-canonical backend.entry path", async () => {
    const source = project({ "src/backend/index.ts": "export function setup() {}" });
    patchManifest(source, (m) => {
      m.backend = { entry: "dist/backend/custom.mjs" };
    });
    await expect(runBuild({ source })).rejects.toThrow(/dist\/backend\/index\.mjs/);
  });

  it("accepts bundled packages declared in dependencies and optionalDependencies, including transitive deps", async () => {
    const source = project({
      "src/backend/index.ts": `
        import { scoped } from "@acme/helper";
        import { opt } from "opt-dep";
        export function setup() { return scoped() + opt(); }
      `,
      "package.json": JSON.stringify({
        name: "demo-ext",
        dependencies: { "@acme/helper": "1.0.0" },
        optionalDependencies: { "opt-dep": "1.0.0" },
      }),
      "node_modules/@acme/helper/package.json":
        '{"name":"@acme/helper","version":"1.0.0","main":"index.js"}',
      "node_modules/@acme/helper/index.js":
        'const t = require("transitive-dep"); exports.scoped = () => t.val;',
      "node_modules/transitive-dep/package.json":
        '{"name":"transitive-dep","version":"1.0.0","main":"index.js"}',
      "node_modules/transitive-dep/index.js": 'exports.val = "a";',
      "node_modules/opt-dep/package.json": '{"name":"opt-dep","version":"1.0.0","main":"index.js"}',
      "node_modules/opt-dep/index.js": 'exports.opt = () => "b";',
    });
    const report = (await runBuild({ source })).backend;
    expect(report?.bundledPackages).toEqual(["@acme/helper", "opt-dep", "transitive-dep"]);
  });

  it("writes an external sourcemap only when requested", async () => {
    const source = project({ "src/backend/index.ts": "export function setup() {}" });
    await runBuild({ source, sourcemap: true });
    expect(existsSync(join(source, "dist/backend/index.mjs.map"))).toBe(true);
    await runBuild({ source, sourcemap: false });
    expect(existsSync(join(source, "dist/backend/index.mjs.map"))).toBe(false);
  });

  it("surfaces unsupported dynamic import warnings and logs a summary line", async () => {
    const source = project({
      "src/backend/index.ts":
        "export async function setup(name: string) { return await import(name); }",
    });
    const logs: string[] = [];
    const report = (await runBuild({ source, onLog: (line) => logs.push(line) })).backend;
    expect(report?.warnings.length).toBeGreaterThan(0);
    expect(report?.warnings.some((w) => w.includes("unsupported-dynamic-import"))).toBe(true);
    expect(
      logs.some(
        (line) =>
          line.startsWith("dist/backend/index.mjs  ") &&
          line.includes(" bytes  sha256 ") &&
          line.endsWith("  bundled: none"),
      ),
    ).toBe(true);
  });

  it("rejects undeclared bundled packages via undeclaredBundledPackages helper", () => {
    const source = project({
      "package.json": '{"name":"p","dependencies":{"declared-pkg":"1.0.0"}}',
    });
    const result = undeclaredBundledPackages({
      source,
      metafile: {
        inputs: {
          "src/backend/index.ts": {
            bytes: 100,
            imports: [
              {
                path: "node_modules/declared-pkg/index.js",
                kind: "import-statement",
                original: "declared-pkg",
              },
              {
                path: "node_modules/@scope/undeclared/index.js",
                kind: "import-statement",
                original: "@scope/undeclared",
              },
              {
                path: "@openmapx/integration-sdk",
                kind: "import-statement",
                external: true,
              },
            ],
          },
          "node_modules/declared-pkg/index.js": {
            bytes: 50,
            imports: [
              {
                path: "node_modules/nested-transitive/index.js",
                kind: "require-call",
                original: "nested-transitive",
              },
            ],
          },
        },
        outputs: {},
      },
    });
    expect(result).toEqual(["@scope/undeclared"]);
  });

  it("does not leave a broken output file behind when a post-build check fails", async () => {
    const source = project({ "src/backend/index.ts": "export const notSetup = 1;" });
    await expect(runBuild({ source })).rejects.toThrow(/must export a function named setup/);
    expect(existsSync(join(source, "dist/backend/index.mjs"))).toBe(false);
  });

  it("rejects SDK subpaths that the installed backend loader cannot resolve", async () => {
    const source = project({
      "src/backend/index.ts":
        'import { x } from "@openmapx/integration-sdk/unknown"; export function setup() { return x; }',
    });
    await expect(runBuild({ source })).rejects.toThrow(
      /The bundle still imports "@openmapx\/integration-sdk\/unknown"/,
    );
  });

  it("refuses native add-ons with the file named in the error", async () => {
    const source = project({
      "src/backend/index.ts":
        'import native from "./native.node"; export function setup() { return native; }',
      "src/backend/native.node": "native binary",
    });
    await expect(runBuild({ source })).rejects.toThrow(
      /Native add-ons cannot be shipped.*native\.node/,
    );
  });

  it("refuses bundles larger than the archive's backend entry limit", async () => {
    const source = project({
      "src/backend/index.ts": `export function setup() { return "${"x".repeat(32 * 1024 * 1024)}"; }`,
    });
    await expect(runBuild({ source })).rejects.toThrow(/exceeds the 33554432-byte limit/);
    expect(existsSync(join(source, "dist/backend/index.mjs"))).toBe(false);
  });

  it("validates community manifest fields before building", async () => {
    const source = project({ "src/backend/index.ts": "export function setup() {}" });
    patchManifest(source, (m) => {
      m.id = "INVALID";
    });
    await expect(runBuild({ source })).rejects.toThrow(/manifest.json is invalid/);
    expect(existsSync(join(source, "dist/backend/index.mjs"))).toBe(false);
  });

  it("builds an explicitly selected JavaScript backend entry", async () => {
    const source = project({ "backend.js": "export function setup() { return 42; }" });
    await runBuild({ source, backendEntry: "backend.js" });
    const module = await import(pathToFileURL(join(source, "dist/backend/index.mjs")).href);
    expect(module.setup()).toBe(42);
  });

  it("surfaces unsupported require call warnings", async () => {
    const source = project({
      "src/backend/index.ts": "export function setup(name: string) { return require(name); }",
    });
    const logs: string[] = [];
    await runBuild({ source, onLog: (line) => logs.push(line) });
    expect(
      logs.some(
        (line) => line.startsWith("warning: ") && line.includes("unsupported-require-call"),
      ),
    ).toBe(true);
  });
});
