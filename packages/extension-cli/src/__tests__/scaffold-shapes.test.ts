import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

const CLI = resolve(__dirname, "../../dist/cli.js");

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-scaffold-shapes-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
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
    expect(manifest.frontend?.entry).toBe(shape === "overlay" ? "dist/web/index.mjs" : undefined);
    expect(validateIntegrationDirectory(dir).valid).toBe(true);

    const pkgText = readFileSync(join(dir, "package.json"), "utf8");
    expect(pkgText).not.toMatch(/__[A-Z_]+__|workspace:/);
    const pkg = JSON.parse(pkgText) as {
      name: string;
      private: boolean;
      dependencies?: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.name).toBe("openmapx-extension-my-demo");
    expect(pkg.private).toBe(true);
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.devDependencies["@openmapx/integration-sdk"]).toBe("^1.0.0");
    if (shape === "overlay") {
      expect(pkg.devDependencies["@openmapx/web-sdk"]).toBe("^1.0.0");
      expect(pkg.devDependencies["@types/react"]).toBe("^19.3.0");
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

describe("CLI binary scaffold subcommands", () => {
  beforeAll(() => {
    execFileSync("pnpm", ["run", "build"], {
      cwd: resolve(__dirname, "../.."),
      encoding: "utf-8",
    });
  });

  it.each([
    ["provider", ["scaffold", "provider", "cli-provider", "--domain", "weather"]],
    ["engine", ["scaffold", "engine", "cli-engine"]],
    ["overlay", ["scaffold", "overlay", "cli-overlay"]],
  ] as const)("scaffolds %s and runs lint, build, validate and package via CLI", (shape, args) => {
    const id = `cli-${shape}`;
    const out = execFileSync(process.execPath, [CLI, ...args, "--out", tmp], {
      encoding: "utf8",
    });
    expect(out).toContain("npm install");
    expect(out).toContain("npm run lint");
    expect(out).toContain("npm run build");
    expect(out).toContain("npm run package");

    const dir = join(tmp, id);
    execFileSync(process.execPath, [CLI, "lint", dir], { encoding: "utf8" });
    execFileSync(process.execPath, [CLI, "build", dir], { encoding: "utf8" });
    execFileSync(process.execPath, [CLI, "validate", dir], { encoding: "utf8" });
    const archive = join(tmp, `${id}.tar.gz`);
    execFileSync(process.execPath, [CLI, "package", dir, "--out", archive], { encoding: "utf8" });
    expect(existsSync(archive)).toBe(true);
  });
});
