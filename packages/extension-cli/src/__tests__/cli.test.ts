import { execFileSync, spawnSync } from "node:child_process";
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
  it("refuses a domain containing quotes and backslashes before creating files", () => {
    expect(() =>
      scaffoldIntegration({ id: "quoted", domain: 'bad"\\domain', outDir: tmp }),
    ).toThrow(/domain/i);
    expect(existsSync(join(tmp, "quoted"))).toBe(false);
  });

  it("creates an integration directory with __ID__ substituted", () => {
    const destDir = scaffoldIntegration({ id: "demo", domain: "map-overlay", outDir: tmp });

    expect(existsSync(destDir)).toBe(true);
    expect(existsSync(join(destDir, "manifest.json"))).toBe(true);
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

  it("scaffolds a portable companion receipt example", () => {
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
    };
    expect(service.id).toBe("my-service");
    expect(service.quality).toBe("community");
    expect(service.platform).toBe("1.0");
    expect(service.version).toBe("1.0.0");
    expect(service).not.toHaveProperty("ownsSchema");
  });

  it.each(["valid-svc", "ext-weather", "pg-cache", "public"])(
    "produces a valid community service manifest for %s",
    (id) => {
      const destPath = scaffoldService({ id, outDir: tmp });
      const parsed: unknown = JSON.parse(readFileSync(destPath, "utf-8"));
      const result = validateServiceManifest(parsed, { firstParty: false });
      expect(result.valid, `manifest validation failed: ${result.errors.join("; ")}`).toBe(true);
    },
  );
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
    await expect(validateAuthoringInput(destDir)).resolves.toEqual({
      valid: true,
      errors: [],
      warnings: [expect.stringContaining("[year] [copyright holder]")],
    });
  });
});

describe("CLI binary (integration + validate + package)", () => {
  it.each(["jsx", "tsx"])("reports the lint scope for web-only %s projects", (ext) => {
    mkdirSync(join(tmp, "src/web"), { recursive: true });
    writeFileSync(join(tmp, `src/web/index.${ext}`), "export const View = () => <div />;");
    const output = execFileSync(process.execPath, [CLI, "lint", tmp], { encoding: "utf8" });
    expect(output).toContain("No backend entry. Only SDK deprecation checks apply.");
    expect(output).toContain("0 errors, 0 warnings");
  });

  it.each(["missing", "broken"])("package reports its own diagnostic for a %s manifest", (kind) => {
    if (kind === "broken") writeFileSync(join(tmp, "manifest.json"), "{ broken");
    const result = spawnSync(
      process.execPath,
      [CLI, "package", tmp, "--out", join(tmp, "broken.tar.gz")],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No manifest.json with a string id in");
    expect(result.stderr).not.toContain("ENOENT");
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
    expect(out).toContain("npm run check-install");

    const dir = join(tmp, id);
    execFileSync(process.execPath, [CLI, "lint", dir], { encoding: "utf8" });
    execFileSync(process.execPath, [CLI, "build", dir], { encoding: "utf8" });
    execFileSync(process.execPath, [CLI, "validate", dir], { encoding: "utf8" });
    const archive = join(tmp, `${id}.tar.gz`);
    execFileSync(process.execPath, [CLI, "package", dir, "--out", archive], { encoding: "utf8" });
    expect(existsSync(archive)).toBe(true);
  });
  beforeAll(() => {
    execFileSync("pnpm", ["run", "build"], {
      cwd: resolve(__dirname, "../.."),
      encoding: "utf-8",
    });
  });

  it("requires the provider domain option", () => {
    const result = spawnSync(
      process.execPath,
      [CLI, "scaffold", "provider", "missing", "--out", tmp],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("required option '--domain <domain>' not specified");
  });

  it.each(["integration", "provider", "engine", "overlay"])(
    "scaffolds %s at the exact directory and refuses conflicts",
    (shape) => {
      const target = join(tmp, "chosen-location");
      const args = [CLI, "scaffold", shape, "directory-demo", "--directory", target];
      if (shape === "provider") args.push("--domain", "weather");
      execFileSync(process.execPath, args, { stdio: "pipe" });
      expect(existsSync(join(target, "manifest.json"))).toBe(true);
      expect(existsSync(join(target, "directory-demo"))).toBe(false);
      const before = readFileSync(join(target, "manifest.json"), "utf8");
      const again = spawnSync(process.execPath, args, { encoding: "utf8" });
      expect(again.status).toBe(1);
      expect(again.stderr).toMatch(/already exists/);
      expect(readFileSync(join(target, "manifest.json"), "utf8")).toBe(before);
      const conflict = spawnSync(process.execPath, [...args, "--out", tmp], { encoding: "utf8" });
      expect(conflict.status).toBe(1);
      expect(conflict.stderr).toMatch(/--directory.*cannot.*--out/i);
      expect(
        execFileSync(process.execPath, [CLI, "scaffold", shape, "--help"], { encoding: "utf8" }),
      ).toContain("--directory");
    },
  );

  it.each(["integration", "provider", "engine", "overlay"])(
    "prints only available next-step scripts for %s",
    (shape) => {
      const args = [CLI, "scaffold", shape, "steps-demo", "--out", tmp];
      if (shape === "provider") args.push("--domain", "weather");
      const output = execFileSync(process.execPath, args, { encoding: "utf8" });
      const pkg = JSON.parse(readFileSync(join(tmp, "steps-demo/package.json"), "utf8"));
      const commands = [...output.matchAll(/npm run ([\w-]+)/g)].map((match) => match[1]);
      expect(commands).toEqual(Object.keys(pkg.scripts).filter((key) => key !== "test"));
      if (shape === "integration") expect(output).toContain("manifest.json");
    },
  );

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

  it("refuses escaped config patterns with the installer's rule and explains literal dots", () => {
    const directory = scaffoldIntegration({ id: "pattern-demo", domain: "knowledge", outDir: tmp });
    const manifestPath = join(directory, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const out = join(tmp, "pattern.tar.gz");
    for (const [pattern, accepted] of [
      ["^https://www\\.ndbc\\.noaa\\.gov/", false],
      ["^https://www[.]ndbc[.]noaa[.]gov/", true],
    ] as const) {
      writeFileSync(
        manifestPath,
        JSON.stringify({
          ...manifest,
          configSchema: { type: "object", properties: { feedUrl: { type: "string", pattern } } },
        }),
      );
      for (const args of [
        ["validate", directory],
        ["package", directory, "--out", out],
      ]) {
        const result = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
        expect(result.status).toBe(accepted ? 0 : 1);
        if (!accepted) {
          expect(result.stderr).toContain("configSchema.properties.feedUrl.pattern");
          expect(result.stderr).toContain("[.]");
          expect(result.stderr).toMatch(/escaped dot/);
          expect(existsSync(out)).toBe(false);
        }
      }
    }
  });

  it.each([
    "LICENSE",
    "LICENCE",
    "COPYING",
    "LICENCE.md",
    "LICENCE.txt",
    "COPYING.md",
    "COPYING.txt",
    "license.txt",
    "Copying.MD",
  ])("warns about a missing code licence until %s is provided", (filename) => {
    const directory = scaffoldIntegration({
      id: "licence-demo",
      domain: "knowledge",
      outDir: tmp,
    });
    rmSync(join(directory, "LICENSE"), { force: true });
    const missing = spawnSync(process.execPath, [CLI, "validate", directory], {
      encoding: "utf8",
    });
    expect(missing.status).toBe(0);
    expect(missing.stderr).toMatch(/WARNING:.*MIT.*LICENSE/);
    writeFileSync(join(directory, filename), "Author's licence text");
    const provided = spawnSync(process.execPath, [CLI, "validate", directory], {
      encoding: "utf8",
    });
    expect(provided.status).toBe(0);
    expect(provided.stderr).not.toContain("WARNING:");
    const archive = join(tmp, "legal.tar.gz");
    execFileSync(process.execPath, [CLI, "package", directory, "--out", archive], {
      stdio: "pipe",
    });
    expect(execFileSync("tar", ["-xOf", archive, filename], { encoding: "utf8" })).toBe(
      "Author's licence text",
    );
  });

  it.each(["validate", "package"])(
    "%s warns until the scaffold's copyright placeholder is filled",
    (command) => {
      const directory = scaffoldIntegration({
        id: "copyright-demo",
        domain: "knowledge",
        outDir: tmp,
      });
      const args =
        command === "validate"
          ? [command, directory]
          : [command, directory, "--out", join(tmp, "copyright.tar.gz")];
      const unfilled = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
      expect(unfilled.status).toBe(0);
      expect(unfilled.stderr).toMatch(/WARNING:.*LICENSE.*\[year\] \[copyright holder\]/);
      writeFileSync(
        join(directory, "LICENSE"),
        readFileSync(join(directory, "LICENSE"), "utf8").replace(
          "[year] [copyright holder]",
          "2026 Example Author",
        ),
      );
      const filled = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
      expect(filled.status).toBe(0);
      expect(filled.stderr).not.toContain("WARNING:");
    },
  );

  it.each([false, true])(
    "packages with notices and missing-text warnings for linked=%s dependencies",
    (linked) => {
      const directory = scaffoldIntegration({
        id: "notice-demo",
        domain: "knowledge",
        outDir: tmp,
      });
      const manifestPath = join(directory, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      writeFileSync(
        manifestPath,
        JSON.stringify({ ...manifest, backend: { entry: "dist/backend/index.mjs" } }),
      );
      writeFileSync(
        join(directory, "package.json"),
        JSON.stringify({
          type: "module",
          dependencies: { "missing-one": "1.0.0", "missing-two": "1.0.0", covered: "1.0.0" },
        }),
      );
      for (const name of ["missing-one", "missing-two", "covered"]) {
        const dep = linked
          ? join(tmp, `dependency-${name}`)
          : join(directory, "node_modules", name);
        mkdirSync(dep, { recursive: true });
        if (linked) {
          mkdirSync(join(directory, "node_modules"), { recursive: true });
          symlinkSync(dep, join(directory, "node_modules", name), "dir");
        }
        writeFileSync(
          join(dep, "package.json"),
          JSON.stringify({ name, version: "1.0.0", license: "MIT", main: "index.js" }),
        );
        writeFileSync(join(dep, "index.js"), "export const value = 1;");
        if (name === "covered")
          writeFileSync(join(dep, "LICENSE"), "Copyright Example. Permission granted.");
      }
      mkdirSync(join(directory, "src/backend"), { recursive: true });
      writeFileSync(
        join(directory, "src/backend/index.ts"),
        'import { value as a } from "missing-one"; import { value as b } from "missing-two"; import { value as c } from "covered"; export function setup() { return a + b + c; }',
      );
      execFileSync(process.execPath, [CLI, "build", directory], { stdio: "pipe" });
      const result = spawnSync(
        process.execPath,
        [CLI, "package", directory, "--out", join(tmp, "notices.tar.gz")],
        { encoding: "utf8" },
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toMatch(/WARNING:.*missing-one@1.0.0.*licence text/);
      expect(result.stderr).toMatch(/WARNING:.*missing-two@1.0.0.*licence text/);
      expect(result.stderr).not.toMatch(/WARNING:.*covered/);
      expect(result.stderr).toMatch(/upstream.*LICENSE|dependency.*ships/i);
      const notices = JSON.parse(
        execFileSync("tar", ["-xOf", join(tmp, "notices.tar.gz"), "dist/licenses.json"], {
          encoding: "utf8",
        }),
      ).notices;
      expect(notices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "covered",
            licenseText: "Copyright Example. Permission granted.",
          }),
          expect.objectContaining({ name: "missing-one" }),
          expect.objectContaining({ name: "missing-two" }),
        ]),
      );
    },
  );

  it("package produces an archive of a declarative integration", () => {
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
    expect(tarContents).not.toContain("companion-response.example.json");
    expect(tarContents).not.toContain("CONTRIBUTOR-CONTRACT.md");
    const checked = spawnSync(process.execPath, [CLI, "check-install", outFile], {
      encoding: "utf8",
      cwd: tmp,
    });
    expect(checked.status).toBe(0);
    expect(checked.stdout).toContain("✓ Archive installation");
    expect(checked.stdout).toContain("- Backend bundle imports: no backend bundle");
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
    const accepted = spawnSync(process.execPath, [CLI, "check-install", outFile], {
      encoding: "utf8",
      cwd: tmp,
    });
    expect(accepted.status).toBe(0);
    expect(accepted.stdout).toContain("✓ Backend bundle imports");

    writeFileSync(
      join(directory, "dist", "backend", "index.mjs"),
      'import "@openmapx/core"; export function setup() {}',
    );
    execFileSync(process.execPath, [CLI, "package", directory, "--out", outFile], {
      cwd: tmp,
      stdio: "pipe",
    });
    const refused = spawnSync(process.execPath, [CLI, "check-install", outFile], {
      encoding: "utf8",
      cwd: tmp,
    });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/Backend bundle imports:.*@openmapx\/core/);
  });
});
