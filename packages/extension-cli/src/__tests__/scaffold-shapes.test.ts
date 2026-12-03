import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  packageIntegration,
  validateIntegrationDirectory,
} from "@openmapx/integration-framework/installer";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  it.each(["../escape", "A", "9x", "x".repeat(49)])(
    "refuses invalid id %s before writing",
    (id) => {
      expect(() => scaffoldExtension({ shape, id, outDir: tmp, ...extra })).toThrow(
        /Invalid integration id/,
      );
      expect(existsSync(join(tmp, id))).toBe(false);
    },
  );

  it("leaves an existing directory untouched", () => {
    const dir = join(tmp, "existing");
    mkdirSync(dir);
    writeFileSync(join(dir, "manifest.json"), "keep these bytes");
    expect(() => scaffoldExtension({ shape, id: "existing", outDir: tmp, ...extra })).toThrow(
      /already exists/,
    );
    expect(readFileSync(join(dir, "manifest.json"), "utf8")).toBe("keep these bytes");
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
    });
    expect(readFileSync(join(dir, ".gitignore"), "utf8").split("\n")).toContain("dist");
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.devDependencies["@openmapx/integration-sdk"]).toBe("^1.0.0");
    if (shape === "overlay") {
      expect(manifest.frontend).toMatchObject({ legend: true, panel: {} });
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
      expect(pkg.devDependencies["@types/react"]).toBe("^19.3.0");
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

  it("runs its checks in the order lint, check-types, test, build, validate, package", () => {
    const dir = scaffoldExtension({ shape, id: "my-demo", outDir: tmp, ...extra });
    const runs = [
      ...readFileSync(join(dir, ".github/workflows/validate.yml"), "utf8").matchAll(
        /run: npm run ([\w-]+)|run: npm (test)/g,
      ),
    ].map((m) => m[1] ?? m[2]);
    expect(runs).toEqual(["lint", "check-types", "test", "build", "validate", "package"]);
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
    expect(validated).toEqual({ valid: true, errors: [] });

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
  expect(validateServiceAuthoringInput(service)).toEqual({
    valid: true,
    errors: [],
    grants: ["reachable-by-platform"],
  });
});

it("requires a domain for the provider shape", () => {
  expect(() => scaffoldExtension({ shape: "provider", id: "x", outDir: tmp })).toThrow(/--domain/);
});

it.each(["geocoding", "not-a-domain", 'bad"\\domain'])(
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
  expect(
    validateServiceAuthoringInput(
      JSON.parse(readFileSync(join(dir, "service/service.json"), "utf8")),
    ).valid,
  ).toBe(true);
});
