import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifySpecifier,
  rewriteSharedImports,
  SHARED_PRELUDE,
} from "../build/shared-modules.js";
import { runBuild } from "../commands/build.js";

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
