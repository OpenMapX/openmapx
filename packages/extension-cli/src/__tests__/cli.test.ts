import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { validateServiceManifest } from "@openmapx/extension-contracts/service";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { scaffoldIntegration, scaffoldService } from "../commands/scaffold.js";
import { runValidate, validateAuthoringInput } from "../commands/validate.js";

const CLI = resolve(__dirname, "../../dist/cli.js");

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-ext-test-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("scaffold integration", () => {
  it("creates an integration directory with __ID__ substituted", () => {
    const destDir = scaffoldIntegration({ id: "demo", domain: "map-overlay", outDir: tmp });

    expect(existsSync(destDir)).toBe(true);
    expect(existsSync(join(destDir, "manifest.json"))).toBe(true);
    expect(existsSync(join(destDir, "map-layer.tsx"))).toBe(false);
    expect(existsSync(join(destDir, "index.ts"))).toBe(false);
    expect(existsSync(join(destDir, "package.json"))).toBe(true);
    expect(existsSync(join(destDir, "package.json.template"))).toBe(false);
    expect(existsSync(join(destDir, "strings", "en.json"))).toBe(true);

    const manifest = JSON.parse(readFileSync(join(destDir, "manifest.json"), "utf-8")) as {
      id: string;
      domains: string[];
      platform: string;
      version: string;
    };
    expect(manifest.id).toBe("demo");
    expect(manifest.domains).toContain("map-overlay");
    expect(manifest.platform).toBe("1.0");
    expect(manifest.version).toBe("1.0.0");
    expect(manifest).not.toHaveProperty("category");

    const pkg = JSON.parse(readFileSync(join(destDir, "package.json"), "utf-8")) as {
      name: string;
    };
    expect(pkg.name).toBe("openmapx-integration-demo");
    expect(JSON.stringify(pkg)).not.toContain("workspace:");
  });

  it("scaffolds a portable companion receipt example without executable presentation code", () => {
    const destDir = scaffoldIntegration({ id: "observations", domain: "knowledge", outDir: tmp });
    const examplePath = join(destDir, "companion-response.example.json");
    expect(existsSync(examplePath)).toBe(true);
    if (!existsSync(examplePath)) return;
    const example = JSON.parse(readFileSync(examplePath, "utf-8"));
    expect(example.records[0].contributors).toEqual([
      {
        sourceId: "observations-observations",
        name: "Example observations",
        licensing: {
          version: 1,
          bindings: [
            {
              scope: "data",
              subject: "Example observations",
              license: { kind: "spdx", expression: "CC-BY-4.0" },
            },
          ],
        },
        attributionText: "Required dataset notice",
      },
      {
        sourceId: "observations-observations",
        name: "Example observations",
        licensing: {
          version: 1,
          bindings: [
            {
              scope: "data",
              subject: "Example observations",
              license: { kind: "spdx", expression: "CC-BY-4.0" },
            },
          ],
        },
        attributionText: "Required redistribution notice",
      },
    ]);
    expect(example.records[0].fieldContributors["details.website"]).toEqual([]);
    expect(example.records[1].contributors).toEqual([]);
    expect(JSON.stringify(example)).not.toContain("__ID__");
    expect(existsSync(join(destDir, "index.ts"))).toBe(false);
    expect(existsSync(join(destDir, "map-layer.tsx"))).toBe(false);
  });

  it("rejects an invalid id", () => {
    expect(() => scaffoldIntegration({ id: "MyDemo", outDir: tmp })).toThrow(
      /Invalid integration id/,
    );
  });

  it("rejects a duplicate id when the directory already exists", () => {
    scaffoldIntegration({ id: "demo", domain: "knowledge", outDir: tmp });
    expect(() => scaffoldIntegration({ id: "demo", domain: "weather", outDir: tmp })).toThrow(
      /already exists/,
    );
  });
});

describe("scaffold service", () => {
  it("creates a service.json with __ID__ substituted", () => {
    const destPath = scaffoldService({ id: "my-service", outDir: tmp });

    expect(existsSync(destPath)).toBe(true);

    const service = JSON.parse(readFileSync(destPath, "utf-8")) as {
      id: string;
      quality: string;
      platform: string;
      version: string;
      ownsSchema: string;
    };
    expect(service.id).toBe("my-service");
    expect(service.quality).toBe("community");
    expect(service.platform).toBe("1.0");
    expect(service.version).toBe("1.0.0");
    expect(service.ownsSchema).toBe("my_service");
  });

  it("produces a service.json that passes the OpenMapX service-manifest validator", () => {
    const destPath = scaffoldService({ id: "valid-svc", outDir: tmp });
    const parsed: unknown = JSON.parse(readFileSync(destPath, "utf-8"));
    const result = validateServiceManifest(parsed, { firstParty: false });
    expect(result.valid, `manifest validation failed: ${result.errors.join("; ")}`).toBe(true);
  });
});

describe("validate", () => {
  it("passes on a freshly scaffolded integration", async () => {
    scaffoldIntegration({ id: "demo-validate", domain: "knowledge", outDir: tmp });
    const destDir = join(tmp, "demo-validate");
    await expect(runValidate(destDir)).resolves.toBeUndefined();
  });

  it("passes a layer-selector preview stored under assets/", async () => {
    scaffoldIntegration({ id: "demo-preview", domain: "knowledge", outDir: tmp });
    const destDir = join(tmp, "demo-preview");
    const manifestPath = join(destDir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<string, unknown>;
    manifest.frontend = {
      layerSelector: {
        group: "map-details",
        labelKey: "layer",
        preview: "assets/layer-preview.svg",
      },
    };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    mkdirSync(join(destDir, "assets"), { recursive: true });
    writeFileSync(join(destDir, "assets", "layer-preview.svg"), "<svg/>");
    await expect(validateAuthoringInput(destDir)).resolves.toEqual({ valid: true, errors: [] });
  });
});

describe("CLI binary (integration + validate + package)", () => {
  beforeAll(() => {
    execFileSync("pnpm", ["run", "build"], {
      cwd: resolve(__dirname, "../.."),
      encoding: "utf-8",
    });
  });

  it("package help does not offer forbidden pre-built runtime bundles", () => {
    const output = execFileSync("node", [CLI, "package", "--help"], {
      encoding: "utf-8",
    });

    expect(output).not.toContain("--no-build");
    expect(output).not.toContain("dist/");
  });

  it("builds from the current directory with an explicit backend entry and source map", () => {
    const directory = scaffoldIntegration({ id: "build-demo", domain: "knowledge", outDir: tmp });
    const manifestPath = join(directory, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, backend: { entry: "dist/backend/index.mjs" } }),
    );
    writeFileSync(join(directory, "backend.js"), "export function setup() { return 42; }");

    const output = execFileSync(
      process.execPath,
      [CLI, "build", "--backend-entry", "backend.js", "--sourcemap", "--no-minify"],
      {
        cwd: directory,
        encoding: "utf8",
      },
    );
    expect(output).toMatch(
      /^dist\/backend\/index\.mjs {2}\d+ bytes {2}sha256 [a-f0-9]{64} {2}bundled: none\n$/,
    );
    expect(existsSync(join(directory, "dist/backend/index.mjs"))).toBe(true);
    expect(existsSync(join(directory, "dist/backend/index.mjs.map"))).toBe(true);
  });

  it("reports build failures on stderr with exit status one", () => {
    const directory = scaffoldIntegration({ id: "empty-demo", domain: "knowledge", outDir: tmp });
    const result = spawnSync(process.execPath, [CLI, "build", directory], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(
      "build failed: Nothing to build: manifest.json declares neither backend.entry nor frontend.entry.\n",
    );
  });

  it("uses bundle --version as extension metadata and preserves global version reporting", () => {
    const out = join(tmp, "extension.json");
    const output = execFileSync(
      "node",
      [
        CLI,
        "bundle",
        "--id",
        "cli-demo",
        "--name",
        "CLI demo",
        "--version",
        "0.3.0",
        "--platform",
        "1.0",
        "--service",
        "https://github.com/example/service,v0.3.0,cli-service",
        "--out",
        out,
      ],
      { encoding: "utf8" },
    );
    expect(output).toContain("Wrote");
    expect(JSON.parse(readFileSync(out, "utf8")).version).toBe("0.3.0");
    const packageVersion = JSON.parse(
      readFileSync(resolve(__dirname, "../../package.json"), "utf8"),
    ).version;
    expect(execFileSync("node", [CLI, "--version"], { encoding: "utf8" }).trim()).toBe(
      packageVersion,
    );
  });

  it("scaffold integration via CLI", () => {
    const output = execFileSync(
      "node",
      [CLI, "scaffold", "integration", "cli-demo", "--domain", "weather", "--out", tmp],
      {
        encoding: "utf-8",
      },
    );
    expect(output).toContain("cli-demo");
    expect(existsSync(join(tmp, "cli-demo", "manifest.json"))).toBe(true);
  });

  it("validate passes on a scaffolded integration", () => {
    execFileSync(
      "node",
      [CLI, "scaffold", "integration", "valid-demo", "--domain", "knowledge", "--out", tmp],
      {
        encoding: "utf-8",
      },
    );
    const output = execFileSync("node", [CLI, "validate", join(tmp, "valid-demo")], {
      encoding: "utf-8",
    });
    expect(output).toContain("valid");
  });

  it("package produces a declarative .tar.gz artifact without runtime bundles", () => {
    execFileSync(
      "node",
      [CLI, "scaffold", "integration", "pack-demo", "--domain", "knowledge", "--out", tmp],
      {
        encoding: "utf-8",
      },
    );
    const outFile = join(tmp, "pack-demo.tar.gz");
    execFileSync("node", [CLI, "package", join(tmp, "pack-demo"), "--out", outFile], {
      encoding: "utf-8",
      cwd: tmp,
    });
    expect(existsSync(outFile)).toBe(true);

    const tarContents = execFileSync("tar", ["-tzf", outFile], { encoding: "utf-8" });
    expect(tarContents).not.toContain("dist/frontend/index.js");
    expect(tarContents).not.toContain("dist/backend/index.mjs");
    expect(tarContents).not.toContain("companion-response.example.json");
    expect(tarContents).not.toContain("CONTRIBUTOR-CONTRACT.md");
  });

  it("package ships the bundle a manifest declares", () => {
    execFileSync(
      "node",
      [CLI, "scaffold", "integration", "bundle-demo", "--domain", "knowledge", "--out", tmp],
      { encoding: "utf-8" },
    );
    const directory = join(tmp, "bundle-demo");
    const manifestPath = join(directory, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, backend: { entry: "dist/backend/index.mjs" } }),
    );
    mkdirSync(join(directory, "dist", "backend"), { recursive: true });
    writeFileSync(join(directory, "dist", "backend", "index.mjs"), "export default {};");
    const outFile = join(tmp, "bundle-demo.tar.gz");
    execFileSync("node", [CLI, "package", directory, "--out", outFile], {
      encoding: "utf-8",
      cwd: tmp,
    });

    const tarContents = execFileSync("tar", ["-tzf", outFile], { encoding: "utf-8" });
    expect(tarContents).toContain("dist/backend/index.mjs");
  });
});
