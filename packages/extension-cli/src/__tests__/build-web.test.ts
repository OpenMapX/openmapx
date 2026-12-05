import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { packageIntegration } from "@openmapx/integration-framework/installer";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifySpecifier,
  rewriteSharedImports,
  SHARED_PRELUDE,
  scriptStringLiteral,
} from "../build/shared-modules.js";
import { runBuild } from "../commands/build.js";
import { validateAuthoringInput } from "../commands/validate.js";

const tempDirs: string[] = [];

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "openmapx-build-web-"));
  tempDirs.push(dir);
  const manifest = {
    id: "demo",
    version: "1.0.0",
    platform: "1.0",
    webPlatform: "1.0",
    author: "Test Author",
    license: "MIT",
    documentation: "https://example.com/docs",
    domains: ["knowledge"],
    quality: "community",
    frontend: { entry: "dist/web/index.mjs" },
    dataSources: [],
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), contents);
  }
  return dir;
}

function patchManifest(source: string, patch: (manifest: Record<string, unknown>) => void): void {
  const path = join(source, "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  patch(manifest);
  writeFileSync(path, JSON.stringify(manifest));
}

const REGISTRY = `
const jsx = (type, props) => ({ type, props });
const barrel = { Box: "Box", SvgIcon: "SvgIcon", boxClasses: "box-classes", createSvgIcon: (path, name) => ({ path, name }) };
const names = Object.freeze({ __esModule: true, ...barrel });
const component = (name) => Object.freeze(Object.create(names, { default: { value: barrel[name], enumerable: true } }));
const react = { useState: (value) => [value, () => {}], version: "19" };
globalThis.__openmapxShared = Object.freeze(Object.assign(Object.create(null), {
  react: { ...react, default: react },
  "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
  "@mui/material/Box": component("Box"),
  "@mui/material/SvgIcon": component("SvgIcon"),
  "@mui/material/styles": { useTheme: () => "theme" },
}));`;

function load(source: string, expression: string, setup = ""): unknown {
  const url = pathToFileURL(join(source, "dist/web/index.mjs")).href;
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `${REGISTRY}\n${setup}\nconst url=${JSON.stringify(url)}; const m=await import(url); console.log(JSON.stringify(${expression}));`,
    ],
    { encoding: "utf8" },
  );
  if (child.status !== 0) throw new Error(child.stderr || String(child.error));
  return JSON.parse(child.stdout);
}

const ESM_LIB = {
  "node_modules/esm-lib/package.json":
    '{"name":"esm-lib","version":"1.0.0","type":"module","main":"index.js"}',
  "node_modules/esm-lib/index.js":
    'import Box from "@mui/material/Box"; export const fromTypeModule = Box;',
  "node_modules/mjs-lib/package.json": '{"name":"mjs-lib","version":"1.0.0","main":"index.mjs"}',
  "node_modules/mjs-lib/index.mjs":
    'import Box, { boxClasses } from "@mui/material/Box"; export const fromMjs = Box; export const named = boxClasses;',
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.each([true, false])("web bundle, minify %s", (minify) => {
  it("turns shared imports, MUI subpaths and JSX into hoisted registry reads", async () => {
    const source = project({
      "src/web/index.tsx": `
        import React, { useState } from "react";
        import Box from "@mui/material/Box";
        import * as styles from "@mui/material/styles";
        function Layer() { useState(0); return <Box id="x" />; }
        export default { mapLayer: Layer, probe: () => [React.version, styles.useTheme()] };`,
    });
    const report = (await runBuild({ source, minify })).web;
    expect(report).toBeDefined();
    const text = readFileSync(join(source, "dist/web/index.mjs"), "utf8");
    expect(readdirSync(join(source, "dist/web"))).toEqual(["index.mjs"]);
    expect(text.startsWith("const __omx=")).toBe(true);
    expect(text.split("\n")[0]).toContain('__omxDefault(__omx("@mui/material/Box"))');
    expect(text).not.toMatch(/\bfrom\s*["']/);
    expect(report?.bundledPackages).toEqual([]);
    expect(report?.sha256).toBe(createHash("sha256").update(text).digest("hex"));
    expect(load(source, "[m.default.mapLayer(), m.default.probe()]")).toEqual([
      { type: "Box", props: { id: "x" } },
      ["19", "theme"],
    ]);
  });

  it("gives the default export to .mjs and type module importers before top-level use", async () => {
    const source = project({
      "src/web/index.tsx":
        'import { fromTypeModule } from "esm-lib"; import { fromMjs, named } from "mjs-lib"; export default { probe: () => [fromTypeModule, fromMjs, named] };',
      ...ESM_LIB,
    });
    await runBuild({ source, minify });
    expect(load(source, "m.default.probe()")).toEqual(["Box", "Box", "box-classes"]);
  });

  it("gives the default export to an author project that sets type module", async () => {
    const source = project({
      "package.json": '{"name":"p","type":"module"}',
      "src/web/index.tsx":
        'import Box from "@mui/material/Box"; export default { probe: () => Box };',
    });
    await runBuild({ source, minify });
    expect(load(source, "m.default.probe()")).toBe("Box");
  });

  it("serves CommonJS require calls from the host registry", async () => {
    const source = project({
      "src/web/index.tsx":
        'import { state, box } from "cjs-lib"; export default { probe: () => [state(), box] };',
      "node_modules/cjs-lib/package.json": '{"name":"cjs-lib","version":"1.0.0","main":"index.js"}',
      "node_modules/cjs-lib/index.js":
        'function d(e) { return e && e.__esModule ? e : { default: e }; } var React = require("react"); var Box = d(require("@mui/material/Box")); exports.state = function () { return React.useState(7)[0]; }; exports.box = Box.default;',
    });
    const report = (await runBuild({ source, minify })).web;
    expect(report?.bundledPackages).toEqual(["cjs-lib"]);
    expect(load(source, "m.default.probe()")).toEqual([7, "Box"]);
  });

  it("bundles one icon with named exports inherited from the host MUI barrel", async () => {
    const source = project({
      "src/web/index.tsx":
        'import Add from "@mui/icons-material/Add"; export default { legend: () => Add };',
      "node_modules/@mui/icons-material/package.json":
        '{"name":"@mui/icons-material","version":"9.5.0","exports":{"./*":"./*.mjs"}}',
      "node_modules/@mui/icons-material/Add.mjs":
        'import createSvgIcon from "./utils/createSvgIcon.mjs"; export default createSvgIcon("path", "Add");',
      "node_modules/@mui/icons-material/utils/createSvgIcon.mjs":
        'export { createSvgIcon as default } from "@mui/material/SvgIcon";',
    });
    await runBuild({ source, minify });
    expect(load(source, "m.default.legend()")).toEqual({ path: "path", name: "Add" });
  });
});

it("names an accepted shared module missing from the host registry", async () => {
  const source = project({
    "src/web/index.tsx":
      'import X from "@mui/material/Button"; export default { legend: () => X };',
  });
  await runBuild({ source });
  expect(() => load(source, "m.default.legend()")).toThrow(/"@mui\/material\/Button".*webPlatform/);
});

it.each([
  [
    "SDK report metadata",
    'import report from "@openmapx/web-sdk/api-report.json"; export default { legend: () => report };',
    /@openmapx\/web-sdk has one entry point/,
  ],
  [
    "backend SDK report metadata",
    'import report from "@openmapx/integration-sdk/api-report.json"; export default { legend: () => report };',
    /backend SDK cannot be used/,
  ],
  [
    "a deep MUI path",
    'import Box from "@mui/material/Box/Box"; export default { legend: () => Box };',
    /Import from "@mui\/material\/Box"/,
  ],
  [
    "an unknown MUI component",
    'import X from "@mui/material/Nope"; export default { legend: () => X };',
    /one component per module/,
  ],
  [
    "a web SDK subpath",
    'import { provideWebSdkHost } from "@openmapx/web-sdk/testing"; export default { legend: provideWebSdkHost };',
    /@openmapx\/web-sdk has one entry point/,
  ],
  [
    "the development JSX runtime",
    'import { jsxDEV } from "react/jsx-dev-runtime"; export default { legend: jsxDEV };',
    /"react\/jsx-dev-runtime" is not provided/,
  ],
  [
    "a react-dom subpath",
    'import { createRoot } from "react-dom/client"; export default { legend: createRoot };',
    /Import from "react-dom"/,
  ],
  [
    "next-intl",
    'import { useTranslations } from "next-intl"; export default { legend: useTranslations };',
    /translation hook from @openmapx\/web-sdk/,
  ],
  [
    "the icon barrel",
    'import { Add } from "@mui/icons-material"; export default { legend: () => Add };',
    /one icon per module/,
  ],
  ["no default export", "export const x = 1;", /default export that maps slot names/],
  [
    "a Node built-in",
    'import fs from "node:fs"; export default { fs };',
    /Could not resolve "node:fs"/,
  ],
])("fails at build time on %s", async (_name, code, message) => {
  await expect(runBuild({ source: project({ "src/web/index.tsx": code }) })).rejects.toThrow(
    message,
  );
});

it("lets the entry re-export a shared name and import a shared module lazily", async () => {
  const source = project({
    "src/web/index.tsx":
      'export { useState } from "react"; const lazy = () => import("react"); export default { lazy };',
  });
  await runBuild({ source });
  expect(load(source, "[m.useState(3)[0], (await m.default.lazy()).version]")).toEqual([3, "19"]);
});

it("ignores a type-only forbidden import", async () => {
  const source = project({
    "src/web/index.tsx":
      'import type { NextConfig } from "next"; export default {} as { c?: NextConfig };',
  });
  await expect(runBuild({ source })).resolves.toHaveProperty("web");
});

it("refuses a bundled second copy of a shared library", async () => {
  const source = project({
    "src/web/index.tsx":
      'import { useTheme } from "@mui/system"; export default { legend: useTheme };',
    "node_modules/@mui/system/package.json":
      '{"name":"@mui/system","version":"9.0.0","module":"index.js"}',
    "node_modules/@mui/system/index.js": "export const useTheme = () => ({});",
  });
  await expect(runBuild({ source })).rejects.toThrow(
    /its own copy of @mui\/system.*src\/web\/index.tsx/,
  );
});

it("embeds CSS modules and global CSS, replacing the style on a second evaluation", async () => {
  const source = project({
    "src/web/index.tsx":
      'import "./style.css"; import classes from "./style.module.css"; export default { classes };',
    "src/web/style.css": ".demo-legend { color: red; }",
    "src/web/style.module.css": ".box { color: blue; }",
  });
  await runBuild({ source });
  expect(readdirSync(join(source, "dist/web"))).toEqual(["index.mjs"]);
  expect(
    load(
      source,
      `(await import(url + "?second"), [styles.length, styles[0].id, styles[0].textContent.includes(".demo-legend"), m.default.classes.box !== "box"])`,
      `
    const styles = [];
    globalThis.document = {
      getElementById: (id) => styles.find((s) => s.id === id),
      createElement: () => ({ replaceWith(s) { styles.splice(styles.indexOf(this), 1, s); } }),
      head: { appendChild: (s) => styles.push(s) },
    };`,
    ),
  ).toEqual([1, "openmapx-integration-demo", true, true]);
});

it("keeps the source map one line below the prelude and removes stale maps", async () => {
  const source = project({
    "src/web/index.tsx":
      'import Box from "@mui/material/Box"; export default { legend: () => Box };',
  });
  await runBuild({ source, sourcemap: true });
  const map = JSON.parse(readFileSync(join(source, "dist/web/index.mjs.map"), "utf8"));
  expect(map.mappings.startsWith(";")).toBe(true);
  expect(map.sources).toEqual(["../../src/web/index.tsx"]);
  await runBuild({ source });
  expect(existsSync(join(source, "dist/web/index.mjs.map"))).toBe(false);
});

it.each(["syntax", "missing source", "manifest", "default export"])(
  "removes stale web code and map after a %s failure",
  async (failure) => {
    const source = project({ "src/web/index.tsx": "export default {};" });
    await runBuild({ source, sourcemap: true });
    if (failure === "syntax") writeFileSync(join(source, "src/web/index.tsx"), "export {");
    if (failure === "missing source") rmSync(join(source, "src/web/index.tsx"));
    if (failure === "manifest")
      patchManifest(source, (m) => {
        m.frontend = { entry: "wrong" };
      });
    if (failure === "default export")
      writeFileSync(join(source, "src/web/index.tsx"), "export const x = 1;");
    await expect(runBuild({ source })).rejects.toThrow();
    expect(existsSync(join(source, "dist/web/index.mjs"))).toBe(false);
    expect(existsSync(join(source, "dist/web/index.mjs.map"))).toBe(false);
  },
);

it("checks the frontend source matrix before building the backend", async () => {
  const source = project({ "src/backend/index.ts": "export function setup() {}" });
  patchManifest(source, (m) => {
    m.backend = { entry: "dist/backend/index.mjs" };
  });
  await expect(runBuild({ source })).rejects.toThrow(
    /declares frontend.entry but src\/web\/index.tsx does not exist/,
  );
  expect(existsSync(join(source, "dist/backend/index.mjs"))).toBe(false);
});

it("refuses web source without a frontend entry", async () => {
  const source = project({ "src/web/index.tsx": "export default {};" });
  patchManifest(source, (m) => {
    m.frontend = { mapLayer: false };
  });
  await expect(runBuild({ source })).rejects.toThrow(
    /does not declare "frontend": \{ "entry": "dist\/web\/index.mjs"/,
  );
});

it("builds a ts fallback and an explicitly selected JavaScript web entry", async () => {
  const source = project({
    "src/web/index.ts": "export default { value: 42 };",
    "web.js": "export default { value: 7 };",
  });
  await runBuild({ source });
  expect(load(source, "m.default.value")).toBe(42);
  await runBuild({ source, webEntry: "web.js" });
  expect(load(source, "m.default.value")).toBe(7);
});

it("warns above one MiB and refuses outputs above the archive limit", async () => {
  const source = project({
    "src/web/index.tsx": `export default { value: "${"x".repeat(1024 * 1024)}" };`,
  });
  const report = (await runBuild({ source })).web;
  expect(report?.warnings).toEqual([
    expect.stringMatching(/dist\/web\/index.mjs is \d+ KiB. Every visitor/),
  ]);
  writeFileSync(
    join(source, "src/web/index.tsx"),
    `export default { value: "${"x".repeat(16 * 1024 * 1024)}" };`,
  );
  await expect(runBuild({ source })).rejects.toThrow(/exceeds the .*byte limit/);
  expect(existsSync(join(source, "dist/web/index.mjs"))).toBe(false);
});

it("requires bundled dependencies to be declared for licence collection", async () => {
  const source = project({
    "src/web/index.tsx":
      'import { fromTypeModule } from "esm-lib"; export default { fromTypeModule };',
    "package.json": '{"name":"p","devDependencies":{"esm-lib":"1.0.0"}}',
    ...ESM_LIB,
  });
  await expect(runBuild({ source })).rejects.toThrow(
    /esm-lib is bundled but listed in devDependencies/,
  );
});

it("uses the production JSX runtime even with a different tsconfig import source", async () => {
  const source = project({
    "src/web/index.tsx":
      'import Box from "@mui/material/Box"; export default { legend: () => <Box /> };',
    "tsconfig.json":
      '{"compilerOptions":{"jsxImportSource":"unavailable-runtime","jsx":"react-jsxdev","paths":{"~/*":["./src/web/*"]}}}',
  });
  await runBuild({ source });
  expect(load(source, "m.default.legend()")).toEqual({ type: "Box", props: {} });
});

it("keeps author aliases when enforcing the shared JSX runtime", async () => {
  const source = project({
    "src/web/index.tsx": 'import Layer from "~/layer"; export default { mapLayer: Layer };',
    "src/web/layer.tsx": 'import Box from "@mui/material/Box"; export default () => <Box />;',
    "tsconfig.json":
      '{"compilerOptions":{"jsxImportSource":"unavailable-runtime","jsx":"react-jsxdev","paths":{"~/*":["./src/web/*"]}}}',
  });
  await runBuild({ source });
  expect(load(source, "m.default.mapLayer()")).toEqual({ type: "Box", props: {} });
});

it("refuses second copies resolved through linked dependencies", async () => {
  const dependency = project({
    "index.js": "export const value = 42;",
    "package.json": '{"name":"@mui/system","module":"index.js"}',
  });
  const source = project({
    "src/web/index.tsx": 'import { value } from "@mui/system"; export default { value };',
  });
  mkdirSync(join(source, "node_modules/@mui"), { recursive: true });
  symlinkSync(dependency, join(source, "node_modules/@mui/system"), "dir");
  await expect(runBuild({ source })).rejects.toThrow(/its own copy of @mui\/system/);
});

it.each([
  ["next/link", /framework is not available/],
  ["@openmapx/core/http", /Host internals/],
  ["@openmapx/integration-framework", /Host internals/],
  ["@openmapx/integration-sdk/http", /backend SDK/],
  ["@emotion/react/jsx-runtime", /Import from "@emotion\/react"/],
  ["maplibre-gl/dist/maplibre-gl.css", /Import from "maplibre-gl"/],
])("refuses %s with author advice", (specifier, message) => {
  expect(classifySpecifier(specifier)).toEqual({
    kind: "refused",
    message: expect.stringMatching(message),
  });
});

it.each(["constructor", "toString", "ordinary-library", "@mui/icons-material/Add"])(
  "leaves unrelated package %s to the bundler",
  (specifier) => {
    expect(classifySpecifier(specifier)).toEqual({ kind: "other" });
  },
);

it.each([
  "const __omx = 1;",
  "function __omxDefault() {}",
  "class __omxRequire {}",
  "const { x: __omx } = x;",
  'import { useState as __omx } from "react";',
  'import __omxDefault from "react";',
  'import * as __omxRequire from "react";',
])("reserves helper bindings in %s", (code) => {
  expect(() => rewriteSharedImports(code)).toThrow(/reserved for the build/);
});

it.each(['import x from "unshared";', "export { x } from 'unshared';"])(
  "refuses surviving imports in %s",
  (code) => {
    expect(() => rewriteSharedImports(code)).toThrow('The bundle still imports "unshared".');
  },
);

it("writes string literals for generated code without markup or line separators", () => {
  const separators = String.fromCharCode(0x2028, 0x2029);
  const value = `</style><script>${separators}"\\`;
  const literal = scriptStringLiteral(value);
  for (const character of ["<", ">", ...separators]) expect(literal).not.toContain(character);
  expect(new Function(`return ${literal};`)()).toBe(value);
});

it("rewrites every static import form while preserving multiline source positions", () => {
  const code =
    'import "react";\nimport D, {default as E, "version" as v, useState} from "react";\nimport {\n useTheme as theme\n} from "@mui/material/styles";\nexport const value=[D,E,v,useState,theme];';
  const rewritten = rewriteSharedImports(code);
  const moduleUrl = `data:text/javascript,${encodeURIComponent(`${SHARED_PRELUDE}${rewritten.head}\n${rewritten.body}`)}`;
  expect(rewritten.body.length).toBe(code.length);
  expect(rewritten.body.split("\n").map((line) => line.length)).toEqual(
    code.split("\n").map((line) => line.length),
  );
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `${REGISTRY}\nconst m = await import(${JSON.stringify(moduleUrl)}); console.log(JSON.stringify([m.value[0]===m.value[1], m.value[2], m.value[3](4)[0], m.value[4]()]));`,
    ],
    { encoding: "utf8" },
  );
  expect(child.status, child.stderr).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual([true, "19", 4, "theme"]);
});

it("builds a pnpm-style symlinked node_modules tree with transitive dependencies deterministically", async () => {
  const createPnpmProject = (): string => {
    const source = project({
      "src/web/index.tsx": 'import { run } from "pkg-a"; export default { run };',
      "package.json": '{"name":"p","dependencies":{"pkg-a":"1.0.0"}}',
      "node_modules/.pnpm/pkg-a@1.0.0/node_modules/pkg-a/package.json":
        '{"name":"pkg-a","version":"1.0.0","module":"index.js"}',
      "node_modules/.pnpm/pkg-a@1.0.0/node_modules/pkg-a/index.js":
        'import { value } from "pkg-b"; export const run = () => "web+" + value;',
      "node_modules/.pnpm/pkg-b@1.0.0/node_modules/pkg-b/package.json":
        '{"name":"pkg-b","version":"1.0.0","module":"index.js"}',
      "node_modules/.pnpm/pkg-b@1.0.0/node_modules/pkg-b/index.js": 'export const value = "b";',
    });
    symlinkSync(".pnpm/pkg-a@1.0.0/node_modules/pkg-a", join(source, "node_modules/pkg-a"), "dir");
    symlinkSync(
      "../../pkg-b@1.0.0/node_modules/pkg-b",
      join(source, "node_modules/.pnpm/pkg-a@1.0.0/node_modules/pkg-b"),
      "dir",
    );
    return source;
  };

  const first = createPnpmProject();
  const second = createPnpmProject();
  const reportFirst = (await runBuild({ source: first })).web;
  const reportSecond = (await runBuild({ source: second })).web;
  expect(reportFirst?.bundledPackages).toEqual(["pkg-a", "pkg-b"]);
  expect(load(first, "m.default.run()")).toBe("web+b");
  const firstCode = readFileSync(join(first, "dist/web/index.mjs"), "utf8");
  expect(firstCode).not.toContain(first);
  expect(firstCode).not.toContain(realpathSync(first));
  expect(reportFirst?.sha256).toBe(reportSecond?.sha256);
  expect(firstCode).toBe(readFileSync(join(second, "dist/web/index.mjs"), "utf8"));
});

describe.each([true, false])("dynamic import of shared modules, minify %s", (minify) => {
  it("matches static import shape in a type-module project and dependency for ES and CJS registry entries", async () => {
    const source = project({
      "package.json": '{"name":"p","type":"module","dependencies":{"dyn-dep":"1.0.0"}}',
      "src/web/index.tsx": `
        import React from "react";
        import Box from "@mui/material/Box";
        import { lazyReact, lazyBox } from "dyn-dep";
        export default {
          async checkOwn() {
            const m = await import("react");
            const lazy = await import("@mui/material/Box");
            return [
              m.default === React && m.useState === React.useState,
              lazy.default === Box,
              lazy.boxClasses,
            ];
          },
          async checkDep() {
            const m = await lazyReact();
            const lazy = await lazyBox();
            return [
              m.default === React && m.useState === React.useState,
              lazy.default === Box,
              lazy.boxClasses,
            ];
          },
        };`,
      "node_modules/dyn-dep/package.json":
        '{"name":"dyn-dep","version":"1.0.0","type":"module","main":"index.js"}',
      "node_modules/dyn-dep/index.js": `
        export const lazyReact = () => import("react");
        export const lazyBox = () => import("@mui/material/Box");`,
    });
    await runBuild({ source, minify });
    expect(load(source, "[await m.default.checkOwn(), await m.default.checkDep()]")).toEqual([
      [true, true, "box-classes"],
      [true, true, "box-classes"],
    ]);
    // CommonJS-shaped registry entry without a default property
    const cjsRegistrySetup = `
      const cjsReact = Object.freeze({ useState: (v) => [v, () => {}], version: "19" });
      globalThis.__openmapxShared = Object.freeze(Object.assign(Object.create(null), {
        react: cjsReact,
        "@mui/material/Box": component("Box"),
      }));`;
    expect(
      load(source, "[await m.default.checkOwn(), await m.default.checkDep()]", cjsRegistrySetup),
    ).toEqual([
      [true, true, "box-classes"],
      [true, true, "box-classes"],
    ]);
  });
});

it("scopes CSS module class names per integration id and keeps them deterministic", async () => {
  const css = `.title { color: red; } .row { color: blue; } @keyframes spin { from { opacity: 0; } to { opacity: 1; } }`;
  const entry = `import styles from "./style.module.css"; export default { styles };`;
  const makeFixture = (id: string): string => {
    const dir = project({ "src/web/index.tsx": entry, "src/web/style.module.css": css });
    patchManifest(dir, (m) => {
      m.id = id;
    });
    return dir;
  };
  const alphaOne = makeFixture("alpha-one");
  const alphaTwo = makeFixture("alpha-one");
  const betaOne = makeFixture("beta-one");

  await runBuild({ source: alphaOne });
  await runBuild({ source: alphaTwo });
  await runBuild({ source: betaOne });

  const domSetup = `
    const styles = [];
    globalThis.document = {
      getElementById: (id) => styles.find((s) => s.id === id),
      createElement: () => ({ replaceWith(s) { styles.splice(styles.indexOf(this), 1, s); } }),
      head: { appendChild: (s) => styles.push(s) },
    };`;
  const a1 = load(alphaOne, "[m.default.styles, styles[0].textContent]", domSetup) as [
    Record<string, string>,
    string,
  ];
  const a2 = load(alphaTwo, "[m.default.styles, styles[0].textContent]", domSetup) as [
    Record<string, string>,
    string,
  ];
  const b1 = load(betaOne, "[m.default.styles, styles[0].textContent]", domSetup) as [
    Record<string, string>,
    string,
  ];

  expect(a1[0]).toEqual(a2[0]);
  expect(a1[1]).toBe(a2[1]);
  expect(a1[0].title).not.toBe(b1[0].title);
  expect(a1[0].row).not.toBe(b1[0].row);
  expect(a1[0].spin).not.toBe(b1[0].spin);
  expect(a1[0].title?.length).toBeGreaterThan(3);
  expect(b1[0].title?.length).toBeGreaterThan(3);
  expect(a1[0].title).toContain("alpha_one");
  expect(b1[0].title).toContain("beta_one");
  expect(a1[1]).toContain(`.${a1[0].title}`);
  expect(b1[1]).toContain(`.${b1[0].title}`);
  expect(readFileSync(join(alphaOne, "dist/web/index.mjs"), "utf8")).toBe(
    readFileSync(join(alphaTwo, "dist/web/index.mjs"), "utf8"),
  );
});

it("allows validate and package after build --sourcemap without shipping source maps", async () => {
  const source = project({
    "src/backend/index.ts": "export function setup() {}",
    "src/web/index.tsx":
      'import Box from "@mui/material/Box"; export default { legend: () => Box };',
  });
  patchManifest(source, (m) => {
    m.backend = { entry: "dist/backend/index.mjs" };
  });
  await runBuild({ source, sourcemap: true });
  expect(existsSync(join(source, "dist/backend/index.mjs.map"))).toBe(true);
  expect(existsSync(join(source, "dist/web/index.mjs.map"))).toBe(true);

  const validation = await validateAuthoringInput(source, "integration");
  expect(validation).toEqual({
    valid: true,
    errors: [],
    warnings: [expect.stringContaining("no LICENSE, LICENCE or COPYING file")],
  });

  const outFile = join(source, "artifact.tar.gz");
  const packaged = await packageIntegration({ rootDir: source, source, outFile });
  expect(packaged.files).toContain("dist/web/index.mjs");
  expect(packaged.files).toContain("dist/backend/index.mjs");
  expect(packaged.files?.some((file) => file.endsWith(".map"))).toBe(false);

  const listed = spawnSync("tar", ["-tzf", outFile], { encoding: "utf8" });
  expect(listed.status, listed.stderr).toBe(0);
  const archiveEntries = listed.stdout.trim().split("\n");
  expect(archiveEntries.some((entry) => entry.endsWith(".map"))).toBe(false);
  expect(archiveEntries).toContain("dist/web/index.mjs");
});

it("warns when a dependency has a nested shared library at a different version and uses the host copy", async () => {
  const source = project({
    "package.json": '{"name":"p","dependencies":{"legacy-widget":"1.0.0"}}',
    "src/web/index.tsx": 'import { version } from "legacy-widget"; export default { version };',
    "node_modules/react/package.json": '{"name":"react","version":"19.3.1"}',
    "node_modules/legacy-widget/package.json":
      '{"name":"legacy-widget","version":"1.0.0","main":"index.js"}',
    "node_modules/legacy-widget/index.js":
      'const React = require("react"); exports.version = () => React.version;',
    "node_modules/legacy-widget/node_modules/react/package.json":
      '{"name":"react","version":"17.0.2","main":"index.js"}',
    "node_modules/legacy-widget/node_modules/react/index.js":
      'exports.version = "NESTED_REACT_17_MARKER";',
  });
  const logs: string[] = [];
  const report = (await runBuild({ source, onLog: (line) => logs.push(line) })).web;
  expect(report?.warnings.length).toBe(1);
  expect(report?.warnings[0]).toContain("legacy-widget");
  expect(report?.warnings[0]).toContain("react");
  expect(report?.warnings[0]).toContain("17.0.2");
  expect(report?.warnings[0]).toContain("19.3.1");
  expect(logs.some((line) => line.startsWith("warning: ") && line.includes("17.0.2"))).toBe(true);
  expect(readFileSync(join(source, "dist/web/index.mjs"), "utf8")).not.toContain(
    "NESTED_REACT_17_MARKER",
  );
  expect(load(source, "m.default.version()")).toBe("19");
});

it("does not warn when a nested shared library matches the project version", async () => {
  const source = project({
    "package.json": '{"name":"p","dependencies":{"same-widget":"1.0.0"}}',
    "src/web/index.tsx": 'import { version } from "same-widget"; export default { version };',
    "node_modules/react/package.json": '{"name":"react","version":"19.3.1"}',
    "node_modules/same-widget/package.json":
      '{"name":"same-widget","version":"1.0.0","main":"index.js"}',
    "node_modules/same-widget/index.js":
      'const React = require("react"); exports.version = () => React.version;',
    "node_modules/same-widget/node_modules/react/package.json":
      '{"name":"react","version":"19.3.1","main":"index.js"}',
    "node_modules/same-widget/node_modules/react/index.js": 'exports.version = "19.3.1";',
  });
  const report = (await runBuild({ source })).web;
  expect(report?.warnings).toEqual([]);
});

it("warns on a pnpm sibling shared library at a different version even without top-level react", async () => {
  const source = project({
    "package.json": '{"name":"p","dependencies":{"pnpm-legacy":"1.0.0"}}',
    "src/web/index.tsx": 'import { version } from "pnpm-legacy"; export default { version };',
    "node_modules/.pnpm/pnpm-legacy@1.0.0/node_modules/pnpm-legacy/package.json":
      '{"name":"pnpm-legacy","version":"1.0.0","main":"index.js"}',
    "node_modules/.pnpm/pnpm-legacy@1.0.0/node_modules/pnpm-legacy/index.js":
      'const React = require("react"); exports.version = () => React.version;',
    "node_modules/.pnpm/react@17.0.2/node_modules/react/package.json":
      '{"name":"react","version":"17.0.2","main":"index.js"}',
    "node_modules/.pnpm/react@17.0.2/node_modules/react/index.js":
      'exports.version = "PNPM_NESTED_17";',
  });
  symlinkSync(
    ".pnpm/pnpm-legacy@1.0.0/node_modules/pnpm-legacy",
    join(source, "node_modules/pnpm-legacy"),
    "dir",
  );
  symlinkSync(
    "../../react@17.0.2/node_modules/react",
    join(source, "node_modules/.pnpm/pnpm-legacy@1.0.0/node_modules/react"),
    "dir",
  );
  const report = (await runBuild({ source })).web;
  expect(report?.warnings).toHaveLength(1);
  expect(report?.warnings[0]).toContain("pnpm-legacy");
  expect(report?.warnings[0]).toContain("react");
  expect(report?.warnings[0]).toContain("17.0.2");
  expect(report?.warnings[0]).toContain("19.3.1");
  expect(load(source, "m.default.version()")).toBe("19");
});

it("pins rewrite behavior for namespace, side-effect, default-as, string-literal, dynamic, and reserved bindings", () => {
  const nsSource = rewriteSharedImports(
    'import * as ReactNS from "react"; export default { ns: ReactNS };',
  );
  expect(nsSource.head).not.toContain("__omxDefault");
  expect(nsSource.head).toContain('const ReactNS=__omx("react");');

  const sideEffect = rewriteSharedImports('import "@mui/material/Button"; export default {};');
  expect(sideEffect.head).toContain('__omx("@mui/material/Button");');

  const defaultAs = rewriteSharedImports(
    'import { default as Styles } from "@mui/material/styles"; export default { Styles };',
  );
  const defaultAsUrl = `data:text/javascript,${encodeURIComponent(`${SHARED_PRELUDE}${defaultAs.head}\n${defaultAs.body}`)}`;
  const defaultAsChild = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `${REGISTRY}\nconst m = await import(${JSON.stringify(defaultAsUrl)}); console.log(JSON.stringify(m.default.Styles.useTheme()));`,
    ],
    { encoding: "utf8" },
  );
  expect(defaultAsChild.status, defaultAsChild.stderr).toBe(0);
  expect(JSON.parse(defaultAsChild.stdout)).toBe("theme");

  const stringNamed = rewriteSharedImports(
    'import { "foo-bar" as fb } from "react"; export default { fb };',
  );
  expect(stringNamed.head).toContain('"foo-bar":fb');

  expect(() => rewriteSharedImports("const __omxI = 1;")).toThrow(/reserved for the build/);
  expect(() => rewriteSharedImports('import __omxI from "react";')).toThrow(
    /reserved for the build/,
  );
  expect(() => rewriteSharedImports('export default () => import("unshared");')).toThrow(
    'The bundle still imports "unshared".',
  );
});

it("executes side-effect shared imports and keeps namespace imports unwrapped at runtime", async () => {
  const sideEffectProject = project({
    "src/web/index.tsx": 'import "@mui/material/Button"; export default {};',
  });
  await runBuild({ source: sideEffectProject });
  expect(() => load(sideEffectProject, "m.default")).toThrow(/"@mui\/material\/Button"/);

  const nsProject = project({
    "src/web/index.tsx":
      'import React from "react"; import * as ReactNS from "react"; export default { same: () => ReactNS.default === React && ReactNS !== React };',
  });
  await runBuild({ source: nsProject });
  expect(load(nsProject, "m.default.same()")).toBe(true);
});

it.each(["{ title }", "* as styles"])(
  "refuses unsupported CSS module import %s with guidance",
  async (binding) => {
    const source = project({
      "src/web/index.tsx": `import ${binding} from "./one.module.css"; export default { value: ${binding.startsWith("{") ? "title" : "styles.title"} };`,
      "src/web/one.module.css": ".title { color: red; }",
    });
    await expect(runBuild({ source })).rejects.toThrow(/CSS modules.*default import/);
  },
);

it("keeps default CSS module exports scoped by file", async () => {
  const source = project({
    "src/web/index.tsx":
      'import one from "./one.module.css"; import other from "./two.module.css"; export default { title: one.title, other: other.title };',
    "src/web/one.module.css": ".title { color: red; }",
    "src/web/two.module.css": ".title { color: blue; }",
  });
  await runBuild({ source });
  const names = load(source, "[m.default.title, m.default.other]") as string[];
  expect(names).toHaveLength(2);
  expect(names[0]).toMatch(/^omx_demo_[a-f0-9]{8}_title$/);
  expect(names[1]).toMatch(/^omx_demo_[a-f0-9]{8}_title$/);
  expect(names[0]).not.toBe(names[1]);
});

it("refuses leftover URL dynamic imports and unresolved optional requires in the web bundle", async () => {
  const urlSource = project({
    "src/web/index.tsx": 'export default { load: () => import("https://example.com/pkg.js") };',
  });
  await expect(runBuild({ source: urlSource })).rejects.toThrow(
    'The bundle still imports "https://example.com/pkg.js".',
  );
  const optSource = project({
    "src/web/index.tsx":
      'export default { load: () => { try { return require("opt-x"); } catch { return null; } } };',
  });
  await expect(runBuild({ source: optSource })).rejects.toThrow(
    'The bundle still imports "opt-x".',
  );
});

it("pins NODE_ENV production define, es2022 target lowering, legalComments stripping, minify default, mainFields, asset loaders, document guard, and manifest frontend.entry message", async () => {
  const source = project({
    "package.json": '{"name":"p","dependencies":{"field-dep":"1.0.0"}}',
    "src/web/index.tsx": `
      import "./style.css";
      import { fromDep } from "field-dep";
      import svg from "./a.svg";
      import png from "./a.png";
      import jpg from "./a.jpg";
      import webp from "./a.webp";
      import woff2 from "./a.woff2";
      const env = process.env.NODE_ENV;
      const devDead = process.env.NODE_ENV === "development" ? require("./never-exists") : "ok";
      const re = /[a-z]/v;
      export default { env, devDead, fromDep, re: re.test("a"), assets: [svg, png, jpg, webp, woff2] };`,
    "src/web/style.css": ".guard-test { color: green; }",
    "src/web/a.svg": "<svg/>",
    "src/web/a.png": "PNG",
    "src/web/a.jpg": "JPG",
    "src/web/a.webp": "WEBP",
    "src/web/a.woff2": "WOFF2",
    "node_modules/field-dep/package.json":
      '{"name":"field-dep","version":"1.0.0","browser":"browser.js","module":"module.js","main":"main.cjs"}',
    "node_modules/field-dep/browser.js":
      '/*! WEB_LICENCE_MARKER */ export const fromDep = "browser";',
    "node_modules/field-dep/module.js": 'export const fromDep = "module";',
    "node_modules/field-dep/main.cjs": 'exports.fromDep = "main";',
  });

  await runBuild({ source });
  const minifiedCode = readFileSync(join(source, "dist/web/index.mjs"), "utf8");
  expect(minifiedCode).not.toContain("WEB_LICENCE_MARKER");
  expect(minifiedCode).not.toContain("/[a-z]/v");
  expect(minifiedCode).not.toContain("// src/web/index.tsx");
  expect(readdirSync(join(source, "dist/web"))).toEqual(["index.mjs"]);
  // Loads cleanly without globalThis.document defined (guards style injection)
  expect(
    load(
      source,
      "[m.default.env, m.default.devDead, m.default.fromDep, m.default.re, m.default.assets.every((a) => a.startsWith('data:'))]",
    ),
  ).toEqual(["production", "ok", "browser", true, true]);

  await runBuild({ source, minify: false });
  const unminifiedCode = readFileSync(join(source, "dist/web/index.mjs"), "utf8");
  expect(unminifiedCode.length).toBeGreaterThan(minifiedCode.length);
  expect(unminifiedCode).toContain("// src/web/index.tsx");

  patchManifest(source, (m) => {
    m.frontend = { entry: "dist/web/custom.mjs" };
  });
  await expect(runBuild({ source })).rejects.toThrow(
    /the only accepted value is "dist\/web\/index\.mjs"/,
  );
});

it.each([
  "react",
  "react-dom",
  "scheduler",
  "maplibre-gl",
  "@emotion/react",
  "@emotion/styled",
  "@emotion/cache",
  "@mui/material",
  "@mui/system",
  "@mui/private-theming",
  "@mui/styled-engine",
  "@tanstack/react-query",
  "@tanstack/query-core",
  "@openmapx/web-sdk",
])("refuses a bundled private copy of %s", async (pkg) => {
  const source = project({
    "src/web/index.tsx": `import { x } from "../../node_modules/${pkg}/index.js"; export default { x };`,
    [`node_modules/${pkg}/package.json`]: JSON.stringify({
      name: pkg,
      version: "1.0.0",
      module: "index.js",
    }),
    [`node_modules/${pkg}/index.js`]: "export const x = 1;",
  });
  await expect(runBuild({ source })).rejects.toThrow(
    new RegExp(`its own copy of ${pkg.replace("/", "\\/")}`),
  );
});
