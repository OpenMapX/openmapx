import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runBuild } from "../commands/build.js";
import { runLint } from "../commands/lint.js";
import { findDeprecatedUse } from "../lint/deprecations.js";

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
      IntegrationContext: {
        kind: "interface",
        signature: "",
        hostImplemented: true,
        members: {
          cron: { signature: "(e: string) => void", deprecated: DEP },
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
    RouteReply: {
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
  "export declare function oldHelper(): void;",
  "export interface IntegrationContext { readonly id: string; cron(e: string): void; reply: RouteReply }",
].join("\n");

describe("openmapx-ext lint", () => {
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

  it("scans a backend written in JavaScript", async () => {
    const source = project({
      "src/backend/index.js": "export const setup = () => fetch('https://example.org');",
    });
    expect((await runLint({ source })).findings.map((f) => [f.file, f.rule])).toEqual([
      ["src/backend/index.js", "provider-http"],
    ]);
  });

  it("fails when the backend entry exists and nothing was scanned", async () => {
    const source = project({ "src/backend/index.cts": "exports.setup = () => {};" });
    await expect(runLint({ source, backendEntry: "src/backend/index.cts" })).rejects.toThrow(
      /No backend module was scanned/,
    );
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
          "openmapx-lint.json": '{"unknownSection":{}}',
        }),
      }),
    ).rejects.toThrow(/unknownSection/);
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

  it("detects deprecated re-exports, namespace accesses, subpath exports, and referenced members", async () => {
    const source = project({
      "tsconfig.json":
        '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","noEmit":true},"include":["src"]}',
      "src/backend/index.ts": [
        'export { oldHelper as reexported } from "@openmapx/integration-sdk";',
        'import * as sdk from "@openmapx/integration-sdk";',
        'import { oldHttp } from "@openmapx/integration-sdk/http";',
        "export function setup(ctx: sdk.IntegrationContext) {",
        "  sdk.oldHelper();",
        "  oldHttp();",
        '  ctx.reply.legacySend("ok");',
        "}",
      ].join("\n"),
      ...sdk(TYPES, REPORT),
    });
    const result = await runLint({ source });
    expect(result.findings.map((f) => [f.line, f.rule, f.severity])).toEqual([
      [1, "deprecated-api", "warning"],
      [3, "deprecated-api", "warning"],
      [5, "deprecated-api", "warning"],
      [7, "deprecated-api", "warning"],
    ]);
    expect(result.findings[3]?.message).toContain("RouteReply.legacySend is deprecated since 1.0");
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

  it("stays quiet when an SDK is not installed and fails when one lacks its report", async () => {
    const backendOnly = project({ "src/backend/index.ts": "export function setup() {}" });
    expect((await runLint({ source: backendOnly })).findings).toEqual([]);
    const broken = project({
      "src/backend/index.ts": "export function setup() {}",
      ...sdk(TYPES, null),
    });
    await expect(runLint({ source: broken })).rejects.toThrow(
      /@openmapx\/integration-sdk is installed without api-report\.json/,
    );
  });

  it("detects deprecated @openmapx/web-sdk exports and members in tsx files", async () => {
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
      "src/web/index.tsx":
        'import { oldHook } from "@openmapx/web-sdk";\nexport function Layer() {\n  const map = oldHook();\n  map.oldZoom();\n  return null;\n}',
      ...sdk(webTypes, webReport, "@openmapx/web-sdk"),
    });
    const result = await runLint({ source });
    expect(result.findings.map((f) => [f.file, f.line, f.rule, f.severity])).toEqual([
      ["src/web/index.tsx", 1, "deprecated-api", "warning"],
      ["src/web/index.tsx", 4, "deprecated-api", "warning"],
    ]);
    expect(result.findings[1]?.message).toContain(
      "MapContextValue.oldZoom is deprecated since 1.0",
    );
  });

  it("prints deprecation warnings after a successful build without failing", async () => {
    const source = project({
      "manifest.json": JSON.stringify({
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
      }),
      "src/backend/index.ts":
        'import { oldHelper } from "@openmapx/integration-sdk";\nexport function setup() { return oldHelper; }',
      ...sdk(TYPES, REPORT),
    });
    const logs: string[] = [];
    const built = await runBuild({ source, onLog: (line) => logs.push(line) });
    expect(built.backend).toBeDefined();
    expect(logs.some((line) => line.includes("oldHelper is deprecated since 1.0"))).toBe(true);
  });
});
