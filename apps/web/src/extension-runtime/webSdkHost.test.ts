// @vitest-environment jsdom

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import muiPackageJson from "@mui/material/package.json";
import { SHARED_MUI_SUBPATHS, SHARED_SPECIFIERS, WEB_SDK_EXPORTS } from "@openmapx/web-sdk/shared";
import { describe, expect, it, vi } from "vitest";
import { webSdkHost } from "./webSdkHost";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

// jsdom replaces the global URL, which fileURLToPath refuses; resolve the path instead.
const WEB_SRC = resolve(fileURLToPath(import.meta.url), "../..");

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

// Statements that import from or re-export the bare package root, side-effect
// imports of it and dynamic imports of it. Type-only statements vanish at
// compile time.
const ROOT_STATEMENT =
  /(?:^|[\n;])\s*((?:import|export)\b[^;]*?\bfrom\s*["']@openmapx\/web-sdk["'])/g;
const ROOT_DYNAMIC =
  /\b(?:import|require)\s*\(\s*["']@openmapx\/web-sdk["']\s*\)|\bimport\s*["']@openmapx\/web-sdk["']/g;

function rootImportsIn(name: string, text: string): string[] {
  const statements = [...text.matchAll(ROOT_STATEMENT)]
    .map((match) => match[1] ?? "")
    .filter((statement) => !/^(?:import|export)\s+type\b/.test(statement))
    .map((statement) => `${name}: ${statement.split("\n")[0]}`);
  const dynamic = [...text.matchAll(ROOT_DYNAMIC)].map((match) => `${name}: ${match[0]}`);
  return [...statements, ...dynamic];
}

function runtimeRootImports(): string[] {
  return sourceFiles(WEB_SRC).flatMap((file) =>
    rootImportsIn(relative(WEB_SRC, file), readFileSync(file, "utf8")),
  );
}

describe("webSdkHost", () => {
  it("implements exactly the contract", () => {
    expect(Object.keys(webSdkHost).sort()).toEqual([...WEB_SDK_EXPORTS].sort());
  });

  it("gives built-in integrations the panel API installed bundles get", async () => {
    expect((await import("@/integration-api/runtime/usePanel")).usePanel).toBe(webSdkHost.usePanel);
    expect((await import("@/integration-api/components/PanelHeader")).PanelHeader).toBe(
      webSdkHost.PanelHeader,
    );
  });

  it("fills the registry with exactly the shared keys", async () => {
    await import("./sharedModules");
    const shared = globalThis.__openmapxShared as Record<string, unknown>;
    expect(Object.keys(shared).sort()).toEqual(
      [...SHARED_SPECIFIERS, ...SHARED_MUI_SUBPATHS.map((n) => `@mui/material/${n}`)].sort(),
    );
    expect(shared["@openmapx/web-sdk"]).toBe(webSdkHost);
    expect(shared.react).toBe(await import("react"));
  });

  it("lists exactly the MUI subpaths that are barrel exports", async () => {
    const barrel = await import("@mui/material");
    const exported = Object.keys(muiPackageJson.exports).map((k) => k.replace(/^\.\//, ""));
    const expected = exported.filter(
      (n) => /^(?:[A-Z][A-Za-z0-9]*|use[A-Z][A-Za-z0-9]*)$/.test(n) && n in barrel,
    );
    expect([...SHARED_MUI_SUBPATHS]).toEqual(expected.sort());
  });

  it("gives every subpath entry the real module's default and named exports", async () => {
    await import("./sharedModules");
    const shared = globalThis.__openmapxShared as Record<string, Record<string, unknown>>;
    for (const name of SHARED_MUI_SUBPATHS) {
      const real = (await import(/* @vite-ignore */ `@mui/material/${name}`)) as Record<
        string,
        unknown
      >;
      const entry = shared[`@mui/material/${name}`];
      for (const key of Object.keys(real)) expect(entry?.[key], `${name}.${key}`).toBe(real[key]);
      expect(entry?.__esModule).toBe(true);
    }
    expect(shared["@mui/material/SvgIcon"]?.createSvgIcon).toBe(
      (await import("@mui/material/utils")).createSvgIcon,
    );
  });

  it("is the only place the app touches the SDK root at run time", () => {
    expect(runtimeRootImports()).toEqual([]);
  });

  it("recognises every run-time form of a root import", () => {
    // Spelled with a placeholder so the scan of this very file finds no import.
    const sample = (text: string) => text.replaceAll("PKG", ["@openmapx", "web-sdk"].join("/"));
    const runtime = [
      'import { useMap } from "PKG";',
      'import "PKG";',
      "import {\n  useMap,\n} from 'PKG';",
      'import { type WebSdk, useMap } from "PKG";',
      'export { useMap } from "PKG";',
      'export * from "PKG";',
      'const sdk = await import("PKG");',
    ];
    for (const text of runtime) expect(rootImportsIn("x.ts", sample(text)), text).toHaveLength(1);
    for (const text of [
      'import type { WebSdk } from "PKG";',
      'export type { WebSdk } from "PKG";',
      'import { WEB_SDK_EXPORTS } from "PKG/shared";',
      'import "PKG/shared";',
    ])
      expect(rootImportsIn("x.ts", sample(text)), text).toEqual([]);
  });
});
