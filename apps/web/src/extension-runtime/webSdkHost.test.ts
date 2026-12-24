// @vitest-environment jsdom

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import muiPackageJson from "@mui/material/package.json";
import { createOverlayStore, registerOverlayEntry } from "@openmapx/core";
import { SHARED_MUI_SUBPATHS, SHARED_SPECIFIERS, WEB_SDK_EXPORTS } from "@openmapx/web-sdk/shared";
import { isValidElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { useInstalledMap } from "./webSdkHooks";
import { webSdkHost } from "./webSdkHost";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

// jsdom replaces the global URL, which fileURLToPath refuses; resolve the path instead.
it("retains the installed SDK chip default and forwards explicit options", () => {
  for (const display of [undefined, "details"] as const) {
    const strip = webSdkHost.AttributionStrip({
      attributions: [],
      maxVisible: 0,
      navigable: false,
      provenanceDisplay: display,
    });
    expect(isValidElement(strip) && strip.props).toMatchObject({
      maxVisible: 0,
      navigable: false,
      provenanceDisplay: display ?? "chips",
    });
  }
});

it("formats distances and areas for extensions in the language of the app", () => {
  document.documentElement.lang = "de";
  try {
    expect(webSdkHost.formatMeasurementDistance(5300)).toBe("5,3 km");
    expect(webSdkHost.formatArea(15_000, "metric")).toBe("1,50 ha");
  } finally {
    document.documentElement.lang = "";
  }
  expect(webSdkHost.formatMeasurementDistance(5300)).toBe("5.3 km");
});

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

const STATIC_STATEMENT =
  /(?:^|[\n;])\s*((?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']|import\s*["']([^"']+)["'])/g;
const DYNAMIC_IMPORT = /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;

/**
 * Value imports in `text` of a module of `apps/web/src` named `module`,
 * whatever the relative or `@/` spelling, as `<name>: static` or
 * `<name>: dynamic`. Type-only statements vanish at compile time.
 */
function moduleImportsIn(name: string, text: string, module: string): string[] {
  const names = (specifier: string | undefined) =>
    specifier !== undefined &&
    (specifier.startsWith(".") || specifier.startsWith("@/")) &&
    specifier
      .replace(/\.tsx?$/, "")
      .split("/")
      .pop() === module;
  const statics = [...text.matchAll(STATIC_STATEMENT)]
    .filter((match) => names(match[2] ?? match[3]))
    .filter((match) => !/^(?:import|export)\s+type\b/.test(match[1] ?? ""))
    .map(() => `${name}: static`);
  const dynamics = [...text.matchAll(DYNAMIC_IMPORT)]
    .filter((match) => names(match[1]))
    .map(() => `${name}: dynamic`);
  return [...statics, ...dynamics];
}

/** Imports of `module` from the app's own, non-test source files. */
function appImportsOf(module: string): string[] {
  return sourceFiles(WEB_SRC)
    .filter((file) => !/\.test\.tsx?$/.test(file))
    .flatMap((file) =>
      moduleImportsIn(relative(WEB_SRC, file), readFileSync(file, "utf8"), module),
    );
}

describe("webSdkHost", () => {
  it("implements exactly the contract", () => {
    expect(Object.keys(webSdkHost).sort()).toEqual([...WEB_SDK_EXPORTS].sort());
  });

  it("hands installed code the map context without the canvas notifications", () => {
    expect(webSdkHost.useMap).toBe(useInstalledMap);
  });

  it("hands installed code only the typed API client methods", () => {
    const client = webSdkHost.apiClient as unknown as Record<string, unknown>;
    expect(Object.isFrozen(client)).toBe(true);
    expect(Object.keys(client).sort()).toEqual(
      ["delete", "get", "getOptional", "patch", "post", "put", "request"].sort(),
    );
    expect("downloadTarget" in client).toBe(false);
    expect("connectionTarget" in client).toBe(false);
  });

  it("returns no overlay transaction record to installed code", () => {
    const id = "web-sdk-host-overlay";
    const store = createOverlayStore({ overlayId: id, extra: {} });
    registerOverlayEntry({ id, getState: store.getState, useActive: () => false, excludes: [] });
    const origin = { kind: "system", reason: "test" } as const;

    expect(webSdkHost.setOverlayLayerVisible(id, true, origin)).toBeUndefined();
    expect(store.getState().layerVisible).toBe(true);
    expect(webSdkHost.runOverlayTransaction(id, { panelOpen: true }, origin)).toBeUndefined();
    expect(store.getState().panelOpen).toBe(true);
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

  it("stays in a chunk only an installed bundle's load pulls in", () => {
    // A static import anywhere else would put MUI's barrel, every shared
    // namespace and the SDK host into the main bundle of every page.
    expect(appImportsOf("sharedModules")).toEqual([
      "extension-runtime/importInstalledModule.ts: dynamic",
    ]);
    expect(appImportsOf("webSdkHost")).toEqual(["extension-runtime/sharedModules.ts: static"]);
  });

  it("recognises every spelling of an import of an app module", () => {
    const found = (text: string) => moduleImportsIn("x.ts", text, "sharedModules");
    for (const text of [
      'import "./sharedModules";',
      'import { registry } from "@/extension-runtime/sharedModules";',
      'export { registry } from "../extension-runtime/sharedModules.ts";',
      'import {\n  registry,\n} from "./sharedModules";',
    ])
      expect(found(text), text).toEqual(["x.ts: static"]);
    expect(found('await import("./sharedModules");')).toEqual(["x.ts: dynamic"]);
    for (const text of [
      'import type { Registry } from "./sharedModules";',
      'import { x } from "./sharedModulesExtra";',
      'import { x } from "shared/sharedModules";',
    ])
      expect(found(text), text).toEqual([]);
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

it("exposes layer registration on the SDK host only, backed by the map registry", async () => {
  const { retainInteractiveLayers } = await import("@/integration-api/map/interactiveLayers");
  expect(webSdkHost.registerInteractiveLayers).toBe(retainInteractiveLayers);
  expect(await import("./webSdkHooks")).not.toHaveProperty("registerInteractiveLayers");
});
