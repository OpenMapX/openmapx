import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateServiceManifest } from "@openmapx/extension-contracts/service";
import {
  packageIntegration,
  validateIntegrationDirectory,
} from "@openmapx/integration-framework/installer";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runBuild } from "../commands/build.js";
import { runLint } from "../commands/lint.js";
import { scaffoldExtension } from "../commands/scaffold.js";
import { validateAuthoringInput } from "../commands/validate.js";
import {
  validateExtensionAuthoringInput,
  validateServiceAuthoringInput,
} from "../extension-validation.js";

let tmp: string;
let tmpRoot: string;

beforeAll(() => {
  execFileSync(
    "pnpm",
    ["--filter", "@openmapx/integration-sdk", "--filter", "@openmapx/web-sdk", "build"],
    { stdio: "pipe" },
  );
}, 60_000);

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "openmapx-scaffold-shapes-"));
  tmp = join(tmpRoot, "output");
  mkdirSync(tmp);
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe.each([
  [
    "provider",
    { domain: "weather" },
    ["src/backend/index.ts", "src/backend/provider.ts", "src/backend/provider.test.ts"],
  ],
  [
    "engine",
    {},
    [
      "src/backend/index.ts",
      "src/backend/provider.ts",
      "src/backend/provider.test.ts",
      "service/service.json",
    ],
  ],
  [
    "overlay",
    {},
    [
      "src/backend/index.ts",
      "src/web/index.tsx",
      "src/web/map-layer.tsx",
      "src/web/legend.tsx",
      "src/web/panel.tsx",
      "migrations/0001_init.sql",
      "messages/en.json",
    ],
  ],
] as const)("scaffold %s", (shape, extra, files) => {
  it("enables Node globals and checks generated source with library checking", () => {
    const dir = scaffoldExtension({ shape, id: "typed-demo", outDir: tmp, ...extra });
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const config = JSON.parse(readFileSync(join(dir, "tsconfig.json"), "utf8"));
    expect(pkg.devDependencies["@types/node"]).toBeTruthy();
    expect(config.compilerOptions.types).toContain("node");
    if (shape === "overlay") {
      expect(pkg.devDependencies["@types/geojson"]).toBeTruthy();
      expect(config.compilerOptions.types).toContain("geojson");
    }
    const modules = join(tmpRoot, "node_modules");
    mkdirSync(join(modules, "@openmapx"), { recursive: true });
    mkdirSync(join(modules, "@types"));
    symlinkSync(resolve(import.meta.dirname, "../../node_modules/vitest"), join(modules, "vitest"));
    symlinkSync(
      resolve(import.meta.dirname, "../../../integration-sdk/node_modules/zod"),
      join(modules, "zod"),
    );
    symlinkSync(
      resolve(import.meta.dirname, "../../../extension-contracts"),
      join(modules, "@openmapx/extension-contracts"),
    );
    mkdirSync(join(modules, "@mui"));
    symlinkSync(
      resolve(import.meta.dirname, "../../../web-sdk/node_modules/@mui/material"),
      join(modules, "@mui/material"),
    );
    for (const sdk of ["integration-sdk", "web-sdk"]) {
      const installed = join(modules, "@openmapx", sdk);
      mkdirSync(installed);
      const sdkRoot = resolve(import.meta.dirname, `../../../${sdk}`);
      const manifest = JSON.parse(readFileSync(join(sdkRoot, "package.json"), "utf8"));
      writeFileSync(
        join(installed, "package.json"),
        JSON.stringify({ ...manifest, exports: manifest.publishConfig.exports }),
      );
      symlinkSync(join(sdkRoot, "dist"), join(installed, "dist"));
    }
    symlinkSync(
      resolve(import.meta.dirname, "../../node_modules/@types/node"),
      join(modules, "@types/node"),
    );
    for (const type of ["react", "geojson"]) {
      symlinkSync(
        resolve(import.meta.dirname, `../../../web-sdk/node_modules/@types/${type}`),
        join(modules, "@types", type),
      );
    }
    const backend = join(dir, "src/backend/index.ts");
    writeFileSync(
      backend,
      `${readFileSync(backend, "utf8")}\nimport { readFileSync } from "node:fs";\nvoid structuredClone(new URL("https://example.com"));\nvoid readFileSync;\n`,
    );
    try {
      execFileSync(
        process.execPath,
        [
          resolve("node_modules/typescript/bin/tsc6"),
          "--noEmit",
          "--project",
          dir,
          "--skipLibCheck",
          "false",
        ],
        // Checking React and MUI declarations can exceed the 15 s unit test
        // budget. Bound tsc itself since execFileSync blocks Vitest's timer.
        { stdio: "pipe", timeout: 30_000 },
      );
    } catch (error) {
      const diagnostics = (error as { stdout?: Buffer }).stdout;
      if (!diagnostics?.length) throw error;
      throw new Error(diagnostics.toString(), { cause: error });
    }
  }, 35_000);

  it("generates the declared MIT licence with replaceable holder information", () => {
    const dir = scaffoldExtension({ shape, id: "licensed", outDir: tmp, ...extra });
    expect(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).license).toBe("MIT");
    const license = readFileSync(join(dir, "LICENSE"), "utf8");
    expect(license).toContain("MIT License");
    expect(license).toContain("Copyright (c) [year] [copyright holder]");
    expect(license).toContain("Permission is hereby granted, free of charge");
    expect(readFileSync(join(dir, "README.md"), "utf8")).toContain("[copyright holder]");
  });
  it("creates a repository whose manifest validates and declares its entries", () => {
    const dir = scaffoldExtension({ shape, id: "my-demo", outDir: tmp, ...extra });
    for (const file of [
      ...files,
      "manifest.json",
      "strings/en.json",
      "package.json",
      "tsconfig.json",
      ".gitignore",
      "extension.source.json",
      ".github/workflows/validate.yml",
      "README.md",
    ]) {
      expect(existsSync(join(dir, file)), file).toBe(true);
    }
    expect(existsSync(join(dir, "gitignore.template"))).toBe(false);
    expect(existsSync(join(dir, "package.json.template"))).toBe(false);

    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    expect(manifest.backend.entry).toBe("dist/backend/index.mjs");
    expect(manifest.domains).toEqual([
      shape === "provider" ? "weather" : shape === "engine" ? "routing" : "map-overlay",
    ]);
    expect(manifest.frontend?.entry).toBe(shape === "overlay" ? "dist/web/index.mjs" : undefined);
    expect(validateIntegrationDirectory(dir).valid).toBe(true);

    const pkgText = readFileSync(join(dir, "package.json"), "utf8");
    expect(pkgText).not.toMatch(/__[A-Z_]+__|workspace:/);
    const pkg = JSON.parse(pkgText) as {
      name: string;
      private: boolean;
      dependencies?: Record<string, string>;
      devDependencies: Record<string, string>;
      scripts: Record<string, string>;
      engines: { node: string };
    };
    expect(pkg.name).toBe("openmapx-extension-my-demo");
    expect(pkg.private).toBe(true);
    expect(pkg.engines).toEqual({ node: ">=24" });
    expect(pkg.scripts).toEqual({
      lint: "openmapx-ext lint .",
      "check-types": "tsc --noEmit",
      test: "vitest run",
      build: "openmapx-ext build .",
      validate: "openmapx-ext validate .",
      package: "openmapx-ext package . --out ../my-demo.tar.gz",
      "check-install": "openmapx-ext check-install ../my-demo.tar.gz",
    });
    expect(readFileSync(join(dir, ".gitignore"), "utf8").split("\n")).toContain("dist");
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.devDependencies["@openmapx/integration-sdk"]).toBe("^1.0.0");
    if (shape === "overlay") {
      expect(manifest.frontend).toMatchObject({
        legend: true,
        panel: {},
        mapControl: true,
        overlay: { id: "my-demo" },
      });
      expect(JSON.parse(readFileSync(join(dir, "messages/en.json"), "utf8"))).toEqual({
        layer: "my-demo",
        title: "my-demo",
        toggleLayer: "Toggle overlay layer",
        legendItem: "Overlay item",
        panelEmpty: "Select a feature on the map to inspect its details.",
      });
      expect(JSON.parse(readFileSync(join(dir, "tsconfig.json"), "utf8")).compilerOptions.jsx).toBe(
        "react-jsx",
      );
      expect(pkg.devDependencies["@openmapx/web-sdk"]).toBe("^1.0.0");
      expect(pkg.devDependencies["@types/react"]).toBe("^19.3.4");
    }

    if (shape !== "overlay") {
      const strings = JSON.parse(readFileSync(join(dir, "strings/en.json"), "utf8"));
      expect(manifest.dataSources).toHaveLength(1);
      expect(manifest.dataSources[0]).toMatchObject({
        sourceId: "my-demo",
        endUserExposure: "server-only",
        licensing: { version: 1 },
      });
      for (const key of ["name", "url", "providerCountry", "providerPrivacyUrl"]) {
        expect(manifest.dataSources[0][key]).toBeTruthy();
      }
      expect(strings.dataSources["my-demo"]).toMatchObject({
        purpose: expect.any(String),
        dataSent: expect.any(String),
        dataReceived: expect.any(String),
      });
      const backend = readFileSync(join(dir, "src/backend/index.ts"), "utf8");
      for (const [, key] of backend.matchAll(/ctx\.config\.(\w+)/g)) {
        expect(manifest.configSchema.properties[key ?? ""]).toMatchObject({ type: "string" });
      }
      expect(readFileSync(join(dir, "src/backend/provider.ts"), "utf8")).toMatch(
        /(?:source|provider): "my-demo"/,
      );
    }

    const extensionSource = JSON.parse(readFileSync(join(dir, "extension.source.json"), "utf8"));
    expect(validateExtensionAuthoringInput(extensionSource)).toEqual({ valid: true, errors: [] });
  });

  it("runs its checks in the order lint, check-types, test, build, validate, package, check-install", () => {
    const dir = scaffoldExtension({ shape, id: "my-demo", outDir: tmp, ...extra });
    const runs = [
      ...readFileSync(join(dir, ".github/workflows/validate.yml"), "utf8").matchAll(
        /run: npm run ([\w-]+)|run: npm (test)/g,
      ),
    ].map((m) => m[1] ?? m[2]);
    expect(runs).toEqual([
      "lint",
      "check-types",
      "test",
      "build",
      "validate",
      "package",
      "check-install",
    ]);
  });

  it("passes lint, build, validate and package as scaffolded, without an install", async () => {
    const dir = scaffoldExtension({ shape, id: "my-demo", outDir: tmp, ...extra });
    const lint = await runLint({ source: dir });
    expect(lint.findings).toEqual([]);
    expect(lint.errorCount).toBe(0);

    const built = await runBuild({ source: dir });
    expect(built.backend?.bundledPackages).toEqual([]);
    expect(Boolean(built.web)).toBe(shape === "overlay");
    if (shape === "overlay") {
      expect(built.web?.bundledPackages).toEqual([]);
    }

    const validated = await validateAuthoringInput(dir, "integration");
    expect(validated).toEqual({
      valid: true,
      errors: [],
      warnings: [expect.stringContaining("[year] [copyright holder]")],
    });

    const outFile = join(tmp, `${shape}-my-demo.tar.gz`);
    const packaged = await packageIntegration({ rootDir: dir, source: dir, outFile });
    expect(existsSync(outFile)).toBe(true);
    expect(packaged.files).toContain("dist/backend/index.mjs");
    if (shape === "overlay") {
      expect(packaged.files).toContain("dist/web/index.mjs");
      expect(packaged.files).toContain("migrations/0001_init.sql");
      expect(packaged.files).toContain("messages/en.json");
    }
  });
});

// ID and destination checks run before scaffoldExtension selects a template.
it.each(["../escape", "A", "9x", "x".repeat(49)])("refuses invalid id %s before writing", (id) => {
  expect(() => scaffoldExtension({ shape: "overlay", id, outDir: tmp })).toThrow(
    /Invalid integration id/,
  );
  expect(existsSync(join(tmp, id))).toBe(false);
});

it("leaves an existing directory untouched", () => {
  const dir = join(tmp, "existing");
  mkdirSync(dir);
  writeFileSync(join(dir, "manifest.json"), "keep these bytes");
  expect(() => scaffoldExtension({ shape: "overlay", id: "existing", outDir: tmp })).toThrow(
    /already exists/,
  );
  expect(readFileSync(join(dir, "manifest.json"), "utf8")).toBe("keep these bytes");
});

it("derives the schema name of the overlay from an id with hyphens", () => {
  const dir = scaffoldExtension({ shape: "overlay", id: "my-overlay", outDir: tmp });
  expect(readFileSync(join(dir, "migrations/0001_init.sql"), "utf8")).toContain("ext_my_overlay.");
  expect(readFileSync(join(dir, "src/backend/index.ts"), "utf8")).toContain("ext_my_overlay.");
  expect(readFileSync(join(dir, "src/backend/index.ts"), "utf8")).not.toContain("ext_my-overlay");
});

it("gives the engine shape a service the integration requires and that asks to be reachable", () => {
  const dir = scaffoldExtension({ shape: "engine", id: "my-engine", outDir: tmp });
  const service = JSON.parse(readFileSync(join(dir, "service/service.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  expect(service.id).toBe("my-engine-engine");
  expect(service.requests).toEqual({ reachableByPlatform: true });
  expect(manifest.requires).toEqual([{ service: "my-engine-engine" }]);
  // The author adds the digest after publishing the image.
  service.container.digest = `sha256:${"a".repeat(64)}`;
  expect(validateServiceAuthoringInput(service)).toEqual({
    valid: true,
    errors: [],
    grants: ["reachable-by-platform"],
  });
});

it("requires a domain for the provider shape", () => {
  expect(() => scaffoldExtension({ shape: "provider", id: "x", outDir: tmp })).toThrow(/--domain/);
});

it.each(["routing", "not-a-domain", 'bad"\\domain'])(
  "refuses unsupported provider domain %s without writing",
  (domain) => {
    expect(() => scaffoldExtension({ shape: "provider", id: "x", domain, outDir: tmp })).toThrow(
      /Supported.*weather/,
    );
    expect(existsSync(join(tmp, "x"))).toBe(false);
  },
);

it("keeps the derived engine service id within the contract limit", () => {
  expect(() => scaffoldExtension({ shape: "engine", id: "a".repeat(42), outDir: tmp })).toThrow(
    /41/,
  );
  const dir = scaffoldExtension({ shape: "engine", id: "a".repeat(41), outDir: tmp });
  const service = JSON.parse(readFileSync(join(dir, "service/service.json"), "utf8"));
  expect(service.id).toHaveLength(48);
  expect(validateServiceManifest(service, { firstParty: false }).errors).toEqual([]);
});
