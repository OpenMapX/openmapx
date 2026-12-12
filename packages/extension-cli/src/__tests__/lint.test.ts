import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBuild } from "../commands/build.js";
import { runLint } from "../commands/lint.js";
import { findDeprecatedUse } from "../lint/deprecations.js";

vi.mock("typescript", async (importOriginal) => {
  const actual = await importOriginal<{ default: typeof ts }>();
  return { default: { ...actual.default, createProgram: vi.fn(actual.default.createProgram) } };
});

const tempDirs: string[] = [];

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "openmapx-lint-test-"));
  tempDirs.push(dir);
  for (const [relPath, contents] of Object.entries(files)) {
    const fullPath = join(dir, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, contents);
  }
  return dir;
}

function sdk(
  types: string,
  report: object | null,
  pkgName = "@openmapx/integration-sdk",
): Record<string, string> {
  const base = `node_modules/${pkgName}`;
  const exportsMap: Record<string, unknown> = {
    ".": { types: "./index.d.ts" },
    "./http": { types: "./http.d.ts" },
  };
  const files: Record<string, string> = {
    [`${base}/index.d.ts`]: types,
    [`${base}/http.d.ts`]: "export declare function oldHttp(): void;",
  };
  if (report !== null) {
    exportsMap["./api-report.json"] = "./api-report.json";
    files[`${base}/api-report.json`] = JSON.stringify(report);
  }
  files[`${base}/package.json`] = JSON.stringify({
    name: pkgName,
    version: "1.0.0",
    exports: exportsMap,
  });
  return files;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const DEP = {
  since: "1.0",
  sinceDate: "2026-12-01",
  removableFrom: "1.2",
  removableAfter: "2027-06-01",
  note: "Use schedule.",
};

const REPORT = {
  schemaVersion: 1,
  package: "@openmapx/integration-sdk",
  governedBy: "platform",
  version: "1.0",
  frozen: true,
  entries: {
    ".": {
      oldHelper: { kind: "function", signature: "(): void", deprecated: DEP },
      OldType: { kind: "type", signature: "string", deprecated: DEP },
      LegacyClient: {
        kind: "class",
        signature: "(): LegacyClient",
        members: {
          oldMethod: { signature: "() => void", deprecated: DEP },
          "static oldStatic": { signature: "() => void", deprecated: DEP },
          "protected oldProtected": { signature: "() => void", deprecated: DEP },
        },
      },
      IntegrationContext: {
        kind: "interface",
        signature: "",
        hostImplemented: true,
        members: {
          cron: { signature: "(e: string) => void", deprecated: DEP },
          "legacyOpt?": { signature: "() => void", deprecated: DEP },
          id: { signature: "string", modifiers: ["readonly"] },
          reply: { signature: "RouteReply" },
        },
      },
    },
    "./http": {
      oldHttp: { kind: "function", signature: "(): void", deprecated: DEP },
    },
  },
  referenced: {
    "RouteReply@packages/integration-framework/src/reply.ts": {
      kind: "interface",
      signature: "",
      members: {
        legacySend: { signature: "(v: unknown) => void", deprecated: DEP },
      },
    },
  },
};

const TYPES = [
  "interface RouteReply { legacySend(v: unknown): void }",
  "export type OldType = string;",
  "export declare function oldHelper(): void;",
  "export declare class LegacyClient { oldMethod(): void; static oldStatic(): void; protected oldProtected(): void; }",
  "export interface IntegrationContext { readonly id: string; cron(e: string): void; legacyOpt?(): void; reply: RouteReply }",
].join("\n");

describe("openmapx-ext lint", () => {
  it("does not accept an SDK report resolved from another package directory", async () => {
    const source = project({
      "src/backend/index.ts": "export function setup() {}",
      ...sdk(TYPES, REPORT),
      "other/api-report.json": JSON.stringify(REPORT),
    });
    const reportPath = join(source, "node_modules/@openmapx/integration-sdk/api-report.json");
    rmSync(reportPath);
    symlinkSync(join(source, "other/api-report.json"), reportPath);
    expect((await runLint({ source })).findings).toEqual([
      expect.objectContaining({ severity: "warning", message: expect.stringContaining("skipped") }),
    ]);
  });

  it("reports raw fetch and a direct cache write in the backend graph as errors", async () => {
    const source = project({
      "src/backend/index.ts":
        'import { load } from "./client.js"; export async function setup(ctx: any) { await ctx.cache.set("k", await load(), 60); }',
      "src/backend/client.ts": "export const load = () => fetch('https://example.org');",
    });
    const result = await runLint({ source });
    expect(result.findings.map((f) => [f.file, f.rule, f.severity])).toEqual([
      ["src/backend/client.ts", "provider-http", "error"],
      ["src/backend/index.ts", "cache-write", "error"],
    ]);
    expect(result.errorCount).toBe(2);
  });

  it("scans backends in JavaScript, .mts and .mjs default entries without writing to disk", async () => {
    for (const entry of [
      "src/backend/index.js",
      "src/backend/index.mts",
      "src/backend/index.mjs",
    ]) {
      const source = project({
        [entry]: "export const setup = () => fetch('https://example.org');",
      });
      const result = await runLint({ source });
      expect(result.findings.map((f) => [f.file, f.rule])).toEqual([[entry, "provider-http"]]);
      expect(existsSync(join(source, "dist"))).toBe(false);
    }
  });

  it.each([
    [
      "paths",
      { "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }) },
      'import { load } from "@/backend/raw"; export const setup = load;',
      "src/backend/raw.ts",
    ],
    [
      "baseUrl",
      { "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: "src" } }) },
      'import { load } from "backend/raw"; export const setup = load;',
      "src/backend/raw.ts",
    ],
    [
      "#imports",
      { "package.json": JSON.stringify({ imports: { "#lib/*": "./src/backend/*" } }) },
      'import { load } from "#lib/raw.ts"; export const setup = load;',
      "src/backend/raw.ts",
    ],
    [".cjs", {}, 'import raw from "./raw.cjs"; export const setup = raw;', "src/backend/raw.cjs"],
    [
      "require()",
      {},
      'const raw = require("./raw.cjs"); exports.setup = raw;',
      "src/backend/raw.cjs",
    ],
    [
      "dist directory",
      {},
      'import { load } from "./dist/raw"; export const setup = load;',
      "src/backend/dist/raw.ts",
    ],
    [
      "test filename",
      {},
      'import { load } from "./raw.test"; export const setup = load;',
      "src/backend/raw.test.ts",
    ],
    [
      "nested source package",
      { "src/backend/nested/package.json": '{"name":"local-source","type":"module"}' },
      'import { load } from "./nested/raw"; export const setup = load;',
      "src/backend/nested/raw.ts",
    ],
  ] as const)("scans bundled modules reached through %s", async (_name, config, entry, rawFile) => {
    const source = project({
      ...config,
      "src/backend/index.js": entry,
      [rawFile]: rawFile.endsWith(".cjs")
        ? "module.exports = () => fetch('https://example.org');"
        : "export const load = () => fetch('https://example.org');",
    });
    expect((await runLint({ source })).findings.map((f) => [f.file, f.rule])).toEqual([
      [rawFile, "provider-http"],
    ]);
    expect(existsSync(join(source, "dist"))).toBe(false);
  });

  it("skips bundled dependencies in node_modules", async () => {
    const source = project({
      "package.json": JSON.stringify({ dependencies: { "fake-dep": "1.0.0" } }),
      "node_modules/fake-dep/package.json": JSON.stringify({ name: "fake-dep", main: "index.js" }),
      "node_modules/fake-dep/index.js": "module.exports = () => fetch('https://example.org');",
      "src/backend/index.ts": 'import dep from "fake-dep"; export const setup = dep;',
    });
    expect((await runLint({ source })).findings).toEqual([]);
  });

  it("fails on nonexistent source, a file path, an empty directory, unparseable manifest, missing explicit entry, or unscannable entry", async () => {
    const empty = project({});
    const missing = join(empty, "does-not-exist");
    await expect(runLint({ source: missing })).rejects.toThrow(/does not exist/i);

    const withFile = project({ "file.txt": "hello" });
    await expect(runLint({ source: join(withFile, "file.txt") })).rejects.toThrow(
      /not a directory/i,
    );

    await expect(runLint({ source: empty })).rejects.toThrow(/Nothing to lint/i);

    const badManifest = project({
      "manifest.json": "{ not valid json",
      "src/backend/index.ts": "export function setup() {}",
    });
    await expect(runLint({ source: badManifest })).rejects.toThrow(/manifest\.json/i);

    const missingExplicit = project({ "src/backend/index.ts": "export function setup() {}" });
    await expect(
      runLint({ source: missingExplicit, backendEntry: "src/backend/nope.ts" }),
    ).rejects.toThrow(/does not exist/);

    const nonJsEntry = project({ "src/backend/data.json": '{"ok":true}' });
    await expect(
      runLint({ source: nonJsEntry, backendEntry: "src/backend/data.json" }),
    ).rejects.toThrow(/No backend module was scanned/);
  });

  it("fails with the build matrix message when manifest.json declares backend.entry without a source entry", async () => {
    const source = project({
      "manifest.json": JSON.stringify({
        id: "demo",
        backend: { entry: "dist/backend/index.mjs" },
      }),
    });
    await expect(runLint({ source })).rejects.toThrow(
      /manifest\.json declares backend\.entry but src\/backend\/index\.ts does not exist\./,
    );
  });

  it("honours openmapx-lint.json and refuses a malformed one", async () => {
    const files = {
      "src/backend/index.ts": "export const setup = () => fetch('http://engine:8989/health');",
    };
    const allowed = {
      providerHttp: {
        "raw-fetch": { "src/backend/index.ts": { count: 1, reason: "engine readiness probe" } },
      },
    };
    expect(
      (
        await runLint({
          source: project({ ...files, "openmapx-lint.json": JSON.stringify(allowed) }),
        })
      ).errorCount,
    ).toBe(0);
    await expect(
      runLint({
        source: project({
          ...files,
          "openmapx-lint.json":
            '{"providerHttp":{"raw-fetch":{"src/backend/index.ts":{"count":1,"reason":""}}}}',
        }),
      }),
    ).rejects.toThrow(/providerHttp\.raw-fetch\.src\/backend\/index\.ts\.reason/);
    await expect(
      runLint({
        source: project({
          ...files,
          "openmapx-lint.json":
            '{"providerHttp":{"raw-fetch":{"src/backend/index.ts":{"count":1.5,"reason":"ok"}}}}',
        }),
      }),
    ).rejects.toThrow(/providerHttp\.raw-fetch\.src\/backend\/index\.ts\.count/);
    await expect(
      runLint({
        source: project({
          ...files,
          "openmapx-lint.json":
            '{"providerHttp":{"raw-fetch":{"src/backend/index.ts":{"count":0,"reason":"ok"}}}}',
        }),
      }),
    ).rejects.toThrow(/providerHttp\.raw-fetch\.src\/backend\/index\.ts\.count/);
    await expect(
      runLint({
        source: project({
          ...files,
          "openmapx-lint.json":
            '{"providerHttp":{"raw-fetch":{"src/backend/index.ts":{"count":1,"reason":"ok","extra":true}}}}',
        }),
      }),
    ).rejects.toThrow(/providerHttp\.raw-fetch\.src\/backend\/index\.ts\.extra/);
    await expect(
      runLint({
        source: project({
          ...files,
          "openmapx-lint.json": '{"providerHttp":{"unknown-rule":{}}}',
        }),
      }),
    ).rejects.toThrow(/providerHttp\.unknown-rule/);
    await expect(
      runLint({
        source: project({
          ...files,
          "openmapx-lint.json": '{"unknownSection":{}}',
        }),
      }),
    ).rejects.toThrow(/unknownSection/);
  });

  it("pins exception count comparison, cache exceptions, stale and unscanned exceptions", async () => {
    const twoFetches = {
      "src/backend/index.ts":
        "export function setup() { fetch('https://a.test'); fetch('https://b.test'); }",
    };
    const wrongHttpCount = await runLint({
      source: project({
        ...twoFetches,
        "openmapx-lint.json": JSON.stringify({
          providerHttp: {
            "raw-fetch": { "src/backend/index.ts": { count: 1, reason: "one only" } },
          },
        }),
      }),
    });
    expect(wrongHttpCount.errorCount).toBe(2);
    expect(
      wrongHttpCount.findings.every((f) => f.message.includes("exception allows 1, found 2")),
    ).toBe(true);

    const oneCache = {
      "src/backend/index.ts":
        'export async function setup(ctx: any) { await ctx.cache.set("k", 1, 60); }',
    };
    const matchingCache = await runLint({
      source: project({
        ...oneCache,
        "openmapx-lint.json": JSON.stringify({
          cacheWrites: { "src/backend/index.ts": { count: 1, reason: "bootstrap write" } },
        }),
      }),
    });
    expect(matchingCache.errorCount).toBe(0);

    const twoCaches = {
      "src/backend/index.ts":
        'export async function setup(ctx: any) { await ctx.cache.set("a", 1, 60); await ctx.cache.set("b", 2, 60); }',
    };
    const wrongCacheCount = await runLint({
      source: project({
        ...twoCaches,
        "openmapx-lint.json": JSON.stringify({
          cacheWrites: { "src/backend/index.ts": { count: 1, reason: "one only" } },
        }),
      }),
    });
    expect(wrongCacheCount.errorCount).toBe(2);
    expect(
      wrongCacheCount.findings.every((f) => f.message.includes("exception allows 1, found 2")),
    ).toBe(true);

    const staleAndUnscanned = await runLint({
      source: project({
        "src/backend/index.ts": "export function setup() {}",
        "openmapx-lint.json": JSON.stringify({
          providerHttp: {
            "raw-fetch": {
              "src/backend/index.ts": { count: 1, reason: "stale" },
              "src/backend/ghost.ts": { count: 1, reason: "unscanned" },
            },
          },
          cacheWrites: {
            "src/backend/ghost.ts": { count: 1, reason: "unscanned cache" },
          },
        }),
      }),
    });
    expect(staleAndUnscanned.errorCount).toBe(3);
    expect(staleAndUnscanned.findings.map((f) => [f.file, f.rule, f.message])).toEqual([
      [
        "src/backend/ghost.ts",
        "cache-write",
        expect.stringContaining("listed as an exception but does not exist"),
      ],
      [
        "src/backend/ghost.ts",
        "provider-http",
        expect.stringContaining("listed as a raw-fetch exception but is not scanned"),
      ],
      [
        "src/backend/index.ts",
        "provider-http",
        expect.stringContaining("has no raw-fetch findings any more"),
      ],
    ]);
  });

  it("reports stale exceptions and credentialed-fetch-json and null-island findings", async () => {
    const source = project({
      "src/backend/index.ts": [
        'import { fetchJson } from "@openmapx/integration-sdk/http";',
        "export async function setup(ctx: any, lat?: number) {",
        '  const key = await ctx.secrets.get("k");',
        '  await fetchJson("https://example.org", { headers: { Authorization: String(key) } });',
        "  return lat ?? 0;",
        "}",
      ].join("\n"),
      "openmapx-lint.json": JSON.stringify({
        cacheWrites: { "src/backend/index.ts": { count: 1, reason: "stale" } },
      }),
    });
    const result = await runLint({ source });
    expect(result.findings.map((f) => [f.line, f.rule])).toEqual([
      [1, "cache-write"],
      [4, "provider-http"],
      [5, "provider-http"],
    ]);
    expect(result.errorCount).toBe(3);
  });

  it("warns about a deprecated export and a deprecated context member", async () => {
    const source = project({
      "tsconfig.json":
        '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","noEmit":true},"include":["src"]}',
      "src/backend/index.ts":
        'import { oldHelper, type IntegrationContext } from "@openmapx/integration-sdk";\nexport function setup(ctx: IntegrationContext) {\n  oldHelper();\n  ctx.cron("* * * * *");\n}',
      ...sdk(TYPES, REPORT),
    });
    const result = await runLint({ source });
    expect(result.findings.map((f) => [f.line, f.rule, f.severity])).toEqual([
      [1, "deprecated-api", "warning"],
      [4, "deprecated-api", "warning"],
    ]);
    expect(result.findings[1]?.message).toBe(
      "IntegrationContext.cron is deprecated since 1.0; it can be removed from 1.2, not before 2027-06-01. Use schedule.",
    );
    expect(result.warningCount).toBe(2);
    expect(result.errorCount).toBe(0);
    expect((await runLint({ source, strict: true })).errorCount).toBe(2);
  });

  it("detects aliased imports, re-exports, namespace accesses, qualified types, subpaths, class/optional/static/protected/referenced members, dedupes, ignores local/d.ts/skipped/shadowed", async () => {
    const source = project({
      "tsconfig.json":
        '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","noEmit":true},"include":["src"]}',
      "src/types.d.ts":
        'import { oldHelper } from "@openmapx/integration-sdk"; export { oldHelper };',
      "src/dist/ignored.ts": 'import { oldHelper } from "@openmapx/integration-sdk"; oldHelper();',
      "src/node_modules/ignored/index.ts":
        'import { oldHelper } from "@openmapx/integration-sdk"; oldHelper();',
      "src/backend/index.ts": [
        'export { oldHelper as reexported } from "@openmapx/integration-sdk";',
        'import { oldHelper as localHelper, LegacyClient } from "@openmapx/integration-sdk";',
        'import * as sdk from "@openmapx/integration-sdk";',
        'import { oldHttp } from "@openmapx/integration-sdk/http";',
        "interface IntegrationContext { cron(): void }",
        "class SubClient extends LegacyClient {",
        "  callProtected() { this.oldProtected(); }",
        "}",
        "export function setup(ctx: sdk.IntegrationContext, t: sdk.OldType, localCtx: IntegrationContext, client: LegacyClient) {",
        "  sdk.oldHelper(); sdk.oldHelper();",
        "  { const sdk = { oldHelper() {} }; sdk.oldHelper(); }",
        "  localHelper(); oldHttp(); void t; new SubClient();",
        "  localCtx.cron();",
        "  ctx.legacyOpt?.();",
        "  client.oldMethod();",
        "  LegacyClient.oldStatic();",
        '  ctx.reply.legacySend("ok");',
        "}",
      ].join("\n"),
      ...sdk(TYPES, REPORT),
    });
    const result = await runLint({ source });
    expect(result.findings.map((f) => [f.file, f.line, f.rule, f.message])).toEqual([
      [
        "src/backend/index.ts",
        1,
        "deprecated-api",
        expect.stringContaining("oldHelper is deprecated"),
      ],
      [
        "src/backend/index.ts",
        2,
        "deprecated-api",
        expect.stringContaining("oldHelper is deprecated"),
      ],
      [
        "src/backend/index.ts",
        4,
        "deprecated-api",
        expect.stringContaining("oldHttp is deprecated"),
      ],
      [
        "src/backend/index.ts",
        7,
        "deprecated-api",
        expect.stringContaining("LegacyClient.oldProtected is deprecated"),
      ],
      [
        "src/backend/index.ts",
        9,
        "deprecated-api",
        expect.stringContaining("OldType is deprecated"),
      ],
      [
        "src/backend/index.ts",
        10,
        "deprecated-api",
        expect.stringContaining("oldHelper is deprecated"),
      ],
      [
        "src/backend/index.ts",
        14,
        "deprecated-api",
        expect.stringContaining("IntegrationContext.legacyOpt is deprecated"),
      ],
      [
        "src/backend/index.ts",
        15,
        "deprecated-api",
        expect.stringContaining("LegacyClient.oldMethod is deprecated"),
      ],
      [
        "src/backend/index.ts",
        16,
        "deprecated-api",
        expect.stringContaining("LegacyClient.oldStatic is deprecated"),
      ],
      [
        "src/backend/index.ts",
        17,
        "deprecated-api",
        expect.stringContaining("RouteReply.legacySend is deprecated"),
      ],
    ]);
  });

  it("skips member pass when tsconfig.json is absent while keeping export checks", () => {
    const source = project({
      "src/backend/index.ts":
        'import { oldHelper } from "@openmapx/integration-sdk";\nexport function setup(ctx: any) { oldHelper(); ctx.cron("*"); }',
      ...sdk(TYPES, REPORT),
    });
    const res = findDeprecatedUse({
      source,
      files: ["src/backend/index.ts"],
      members: true,
    });
    expect(res.uses).toHaveLength(1);
    expect(res.uses[0]?.symbol).toBe("oldHelper");
    expect(res.skipped).toContain("tsconfig.json");
  });

  it("limits SDK namespace shadowing to the declaration's scope", () => {
    const source = project({
      "src/backend/index.ts": [
        'import * as sdk from "@openmapx/integration-sdk";',
        "function local({ nested: [sdk] }) { sdk.oldHelper(); }",
        "function hoisted() { if (ready) { var sdk = localSdk; } sdk.oldHelper(); }",
        "{ class sdk { static oldHelper() {} } sdk.oldHelper(); }",
        "for (const { sdk } of contexts) sdk.oldHelper();",
        "try {} catch ({ sdk }) { sdk.oldHelper(); }",
        "sdk.oldHelper();",
      ].join("\n"),
      ...sdk(TYPES, REPORT),
    });
    const { uses } = findDeprecatedUse({ source, files: ["src/backend/index.ts"], members: false });
    expect(uses.map(({ line, symbol }) => [line, symbol])).toEqual([[7, "oldHelper"]]);
  });

  it("checks SDK instance members when a local variable shadows a namespace import", async () => {
    const source = project({
      "tsconfig.json":
        '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler"},"include":["src"]}',
      "src/backend/index.ts":
        'import * as sdk from "@openmapx/integration-sdk"; import { LegacyClient } from "@openmapx/integration-sdk"; export function setup() { const sdk = new LegacyClient(); sdk.oldMethod(); }',
      ...sdk(TYPES, REPORT),
    });
    expect((await runLint({ source })).findings).toEqual([
      expect.objectContaining({
        rule: "deprecated-api",
        message: expect.stringContaining("LegacyClient.oldMethod is deprecated"),
      }),
    ]);
  });

  it("stays quiet when an SDK is not installed, and emits one skip warning without hiding other findings when an SDK lacks its report", async () => {
    const backendOnly = project({ "src/backend/index.ts": "export function setup() {}" });
    expect((await runLint({ source: backendOnly, strict: true })).findings).toEqual([]);

    const brokenWithFetch = project({
      "src/backend/index.ts":
        'import { oldHelper } from "@openmapx/integration-sdk";\nexport const setup = () => { oldHelper(); return fetch("https://example.org"); };',
      ...sdk(TYPES, null),
    });
    const brokenResult = await runLint({ source: brokenWithFetch });
    expect(brokenResult.errorCount).toBe(1);
    expect(brokenResult.warningCount).toBe(1);
    expect(brokenResult.findings).toEqual([
      expect.objectContaining({
        rule: "deprecated-api",
        severity: "warning",
        message: expect.stringMatching(/skipped.*@openmapx\/integration-sdk.*api-report\.json/i),
      }),
      expect.objectContaining({
        file: "src/backend/index.ts",
        rule: "provider-http",
        severity: "error",
      }),
    ]);

    // Realpath check: a parent node_modules with a report must not satisfy a local SDK that lacks one.
    const nested = project({
      ...sdk(TYPES, REPORT),
      "child/src/backend/index.ts":
        'import { oldHelper } from "@openmapx/integration-sdk";\nexport function setup() { oldHelper(); }',
      "child/node_modules/@openmapx/integration-sdk/package.json": JSON.stringify({
        name: "@openmapx/integration-sdk",
        version: "1.0.0",
        types: "./index.d.ts",
      }),
      "child/node_modules/@openmapx/integration-sdk/index.d.ts": TYPES,
    });
    const nestedResult = await runLint({ source: join(nested, "child") });
    const strict = await runLint({ source: join(nested, "child"), strict: true });
    expect(strict.errorCount).toBe(1);
    expect(strict.warningCount).toBe(0);
    expect(strict.findings).toEqual([
      expect.objectContaining({
        rule: "deprecated-api",
        severity: "error",
        message: expect.stringMatching(/skipped.*api-report\.json/i),
      }),
    ]);
    expect(nestedResult.errorCount).toBe(0);
    expect(nestedResult.warningCount).toBe(1);
    expect(nestedResult.findings[0]?.message).toMatch(/skipped.*api-report\.json/i);
  });

  it.each(["tsx", "jsx"])("detects deprecated web SDK exports and members in %s", async (ext) => {
    const webReport = {
      schemaVersion: 1,
      package: "@openmapx/web-sdk",
      governedBy: "webPlatform",
      version: "1.0",
      frozen: true,
      entries: {
        ".": {
          oldHook: { kind: "function", signature: "(): MapContextValue", deprecated: DEP },
          MapContextValue: {
            kind: "interface",
            signature: "",
            hostImplemented: true,
            members: {
              oldZoom: { signature: "() => void", deprecated: DEP },
            },
          },
        },
      },
    };
    const webTypes =
      "export interface MapContextValue { oldZoom(): void }\nexport declare function oldHook(): MapContextValue;";
    const source = project({
      "tsconfig.json":
        '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","jsx":"preserve","noEmit":true},"include":["src"]}',
      [`src/web/index.${ext}`]:
        'import { oldHook } from "@openmapx/web-sdk";\nexport function Layer() {\n  const map = oldHook();\n  map.oldZoom();\n  return null;\n}',
      ...sdk(webTypes, webReport, "@openmapx/web-sdk"),
    });
    const result = await runLint({ source });
    expect(result.backendScanned).toBe(false);
    expect(result.findings.map((f) => [f.file, f.line, f.rule, f.severity])).toEqual([
      [`src/web/index.${ext}`, 1, "deprecated-api", "warning"],
      [`src/web/index.${ext}`, 4, "deprecated-api", "warning"],
    ]);
    expect(result.findings[1]?.message).toContain(
      "MapContextValue.oldZoom is deprecated since 1.0",
    );
  });

  it("prints sorted export deprecation warnings after a successful build without creating a TypeScript program or failing on scan errors", async () => {
    const manifest = JSON.stringify({
      id: "demo-build-dep",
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
    });
    const source = project({
      "manifest.json": manifest,
      "tsconfig.json":
        '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","noEmit":true},"include":["src"]}',
      "src/backend/index.ts": [
        'import * as sdk from "@openmapx/integration-sdk";',
        "export function setup(ctx: sdk.IntegrationContext) { sdk.oldHelper(); ctx.cron('* * * * *'); return oldHttp; }",
        'import { oldHttp } from "@openmapx/integration-sdk/http";',
      ].join("\n"),
      ...sdk(TYPES, REPORT),
    });
    const logs: string[] = [];
    vi.mocked(ts.createProgram).mockClear();
    const built = await runBuild({ source, onLog: (line) => logs.push(line) });
    expect(built.backend).toBeDefined();
    expect(ts.createProgram).not.toHaveBeenCalled();
    const depLogs = logs.filter((line) => line.includes("deprecated-api"));
    expect(depLogs).toEqual([
      expect.stringContaining("src/backend/index.ts:2  deprecated-api  oldHelper is deprecated"),
      expect.stringContaining("src/backend/index.ts:3  deprecated-api  oldHttp is deprecated"),
    ]);

    vi.mocked(ts.createProgram).mockClear();
    const badTsconfig = project({
      "manifest.json": manifest,
      "tsconfig.json": '{"extends":"./does-not-exist-base.json"}',
      "src/backend/index.ts":
        'import { oldHelper } from "@openmapx/integration-sdk";\nexport function setup() { return oldHelper; }',
      ...sdk(TYPES, REPORT),
    });
    const badTsLogs: string[] = [];
    await runBuild({ source: badTsconfig, onLog: (line) => badTsLogs.push(line) });
    expect(badTsLogs.some((line) => line.includes("oldHelper is deprecated"))).toBe(true);
    expect(badTsLogs.some((line) => line.includes("deprecation check skipped"))).toBe(false);
    expect(ts.createProgram).not.toHaveBeenCalled();

    const brokenSdk = project({
      "manifest.json": manifest,
      "src/backend/index.ts": "export function setup() {}",
      ...sdk(TYPES, null),
    });
    const brokenLogs: string[] = [];
    const builtBroken = await runBuild({
      source: brokenSdk,
      onLog: (line) => brokenLogs.push(line),
    });
    expect(builtBroken.backend).toBeDefined();
    expect(brokenLogs.some((line) => /skipped.*api-report\.json/i.test(line))).toBe(true);

    const malformedSdk = project({
      "manifest.json": manifest,
      "src/backend/index.ts": "export function setup() {}",
      "node_modules/@openmapx/integration-sdk/package.json": JSON.stringify({
        name: "@openmapx/integration-sdk",
        version: "1.0.0",
        exports: { ".": { types: "./index.d.ts" }, "./api-report.json": "./api-report.json" },
      }),
      "node_modules/@openmapx/integration-sdk/index.d.ts": TYPES,
      "node_modules/@openmapx/integration-sdk/api-report.json": "{ broken json",
    });
    const malformedLogs: string[] = [];
    const builtMalformed = await runBuild({
      source: malformedSdk,
      onLog: (line) => malformedLogs.push(line),
    });
    expect(builtMalformed.backend).toBeDefined();
    expect(malformedLogs.some((line) => /deprecation check skipped/i.test(line))).toBe(true);

    const unreadableSources = project({
      "manifest.json": manifest,
      src: "this path is a file, so a source-directory walk cannot read it",
      "backend.ts": "export function setup() {}",
    });
    const walkLogs: string[] = [];
    await expect(
      runBuild({
        source: unreadableSources,
        backendEntry: "backend.ts",
        onLog: (line) => walkLogs.push(line),
      }),
    ).resolves.toHaveProperty("backend");
    expect(walkLogs.some((line) => /deprecation check skipped/i.test(line))).toBe(true);
  });
});
