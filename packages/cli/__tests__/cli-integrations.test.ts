import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { services } from "@openmapx/core/server";
import {
  backupInstalledIntegration,
  packageIntegration,
  restoreInstalledIntegration,
} from "@openmapx/integration-framework/installer";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatIntegrationsTable,
  installIntegration,
  listIntegrations,
  registerIntegrationsCommands,
  removeIntegration,
  validateIntegration,
} from "../src/commands/integrations";

vi.mock("../src/lib/agent-integrations", async (original) => ({
  ...(await original<typeof import("../src/lib/agent-integrations")>()),
  runsInAgent: () => false,
  agentContainerRunning: async () => false,
}));

let tmp: string;

function writeIntegration(
  parent: "integrations" | "custom_integrations",
  id: string,
  body: Record<string, unknown>,
) {
  const dir = join(tmp, parent, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(body), "utf-8");
}

const baseManifest = {
  name: "Test",
  version: "1.0.0",
  domains: ["map-overlay"],
  quality: "community",
  platform: "1.0",
};

/** Manifest fields declaring one data source whose logo is `logoAsset`. */
function logoSources(logoAsset: string): Record<string, unknown> {
  return {
    dataSources: [
      {
        sourceId: "acme-feed",
        name: "Acme publisher",
        url: "https://acme.example/",
        providerCountry: "DE",
        providerPrivacyUrl: "https://acme.example/privacy",
        logoAsset,
        licensing: {
          version: 1,
          bindings: [
            { scope: "data", subject: "Data", license: { kind: "spdx", expression: "CC-BY-4.0" } },
          ],
        },
      },
    ],
  };
}

/** Files below `dist/web/` other than the entry, and the path the refusal names. */
const EXTRA_WEB_FILES = [
  { label: "a code chunk", path: "dist/web/chunk.mjs", named: "dist/web/chunk.mjs" },
  { label: "a source map", path: "dist/web/index.mjs.map", named: "dist/web/index.mjs.map" },
  { label: "a second entry", path: "dist/web/other/index.mjs", named: "dist/web/other" },
];

function extraWebFileRefusal(named: string): RegExp {
  return new RegExp(
    `${named.replaceAll(".", "\\.")} is not part of the archive layout; an extension's browser code must be one bundled file, dist/web/index\\.mjs`,
  );
}

function writeTarGz(sourceDir: string, artifactPath: string): void {
  const result = spawnSync("tar", ["-czf", artifactPath, "-C", sourceDir, "."], {
    stdio: "pipe",
    // macOS tar would otherwise add AppleDouble `._*` members beside each file.
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  if (result.status !== 0) {
    throw new Error(result.stderr.toString() || `tar exited with ${result.status}`);
  }
}

interface TarFixtureEntry {
  name: string;
  type?: "0" | "1" | "2" | "5" | "7" | "g" | "x";
  mode?: number;
  data?: Buffer | string;
  linkName?: string;
  claimedSize?: number;
  omitPadding?: boolean;
}

function writeTarOctal(header: Buffer, offset: number, length: number, value: number): void {
  const encoded = `${value.toString(8).padStart(length - 1, "0")}\0`;
  header.write(encoded, offset, length, "ascii");
}

function tarFixtureEntry(entry: TarFixtureEntry): Buffer {
  const payload = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? "", "utf-8");
  const claimedSize = entry.claimedSize ?? payload.length;
  const header = Buffer.alloc(512);
  header.write(entry.name, 0, 100, "utf-8");
  writeTarOctal(header, 100, 8, entry.mode ?? 0o644);
  writeTarOctal(header, 108, 8, 0);
  writeTarOctal(header, 116, 8, 0);
  writeTarOctal(header, 124, 12, claimedSize);
  writeTarOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write(entry.type ?? "0", 156, 1, "ascii");
  if (entry.linkName) header.write(entry.linkName, 157, 100, "utf-8");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  writeTarOctal(header, 148, 8, checksum);

  if (entry.omitPadding) return Buffer.concat([header, payload]);
  if (claimedSize !== payload.length) {
    throw new Error("Padded tar fixtures require payload length to match the claimed size");
  }
  const padding = Buffer.alloc((512 - (payload.length % 512)) % 512);
  return Buffer.concat([header, payload, padding]);
}

function writeTarFixture(
  artifactPath: string,
  entries: TarFixtureEntry[],
  options: { endBlocks?: boolean } = {},
): void {
  const blocks = entries.map(tarFixtureEntry);
  if (options.endBlocks ?? true) blocks.push(Buffer.alloc(1024));
  writeFileSync(artifactPath, gzipSync(Buffer.concat(blocks)));
}

function paxRecord(key: string, value: string): Buffer {
  const body = Buffer.from(`${key}=${value}\n`, "utf-8");
  let length = body.length + 2;
  for (;;) {
    const next = Buffer.byteLength(String(length)) + 1 + body.length;
    if (next === length) return Buffer.concat([Buffer.from(`${length} `), body]);
    length = next;
  }
}

function manifestTarEntry(id: string): TarFixtureEntry {
  return {
    name: "manifest.json",
    data: JSON.stringify({ ...baseManifest, id }),
  };
}

async function expectArtifactRejection(
  artifactPath: string,
  id: string,
  message: RegExp,
): Promise<void> {
  await expect(
    installIntegration({ source: artifactPath, sourceKind: "artifact", rootDir: tmp }),
  ).rejects.toThrow(message);
  expect(existsSync(join(tmp, "custom_integrations", id))).toBe(false);
  const staging = join(tmp, "custom_integrations", ".staging");
  expect(existsSync(staging) ? readdirSync(staging) : []).toEqual([]);
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-cli-int-"));
  writeFileSync(join(tmp, "pnpm-workspace.yaml"), "packages: []\n");
  // findRepoRoot needs at least one OpenMapX-specific top-level dir.
  mkdirSync(join(tmp, "services"), { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("listIntegrations", () => {
  it("returns nothing when custom_integrations is missing", () => {
    expect(listIntegrations({ rootDir: tmp })).toEqual([]);
  });

  it("lists installed community integrations", () => {
    writeIntegration("custom_integrations", "weather-radar", {
      ...baseManifest,
      id: "weather-radar",
    });
    writeIntegration("custom_integrations", "ads-b", { ...baseManifest, id: "ads-b" });
    const list = listIntegrations({ rootDir: tmp });
    expect(list.map((i) => i.id)).toEqual(["ads-b", "weather-radar"]);
  });

  it("ignores entries without a manifest.json", () => {
    mkdirSync(join(tmp, "custom_integrations", "incomplete"), { recursive: true });
    expect(listIntegrations({ rootDir: tmp })).toEqual([]);
  });

  it("includes built-in integrations when --include-built-in is set", () => {
    writeIntegration("integrations", "core-feature", {
      ...baseManifest,
      id: "core-feature",
      quality: "built-in",
    });
    writeIntegration("custom_integrations", "weather-radar", {
      ...baseManifest,
      id: "weather-radar",
    });
    const list = listIntegrations({ rootDir: tmp, includeBuiltIn: true });
    expect(list.map((i) => i.id)).toEqual(["core-feature", "weather-radar"]);
  });

  it("formats installed declarative integrations as a table", () => {
    writeIntegration("custom_integrations", "weather-radar", {
      ...baseManifest,
      id: "weather-radar",
    });
    const out = formatIntegrationsTable(listIntegrations({ rootDir: tmp }));
    expect(out).toContain("weather-radar");
    expect(out).toContain("community");
  });
});

describe("integrations command policy", () => {
  it("has no build subcommand", () => {
    const program = new Command();
    registerIntegrationsCommands(program);
    const integrations = program.commands.find((command) => command.name() === "integrations");
    const commandNames = integrations?.commands.map((command) => command.name()) ?? [];
    const install = integrations?.commands.find((command) => command.name() === "install");
    const packageCommand = integrations?.commands.find((command) => command.name() === "package");

    expect(commandNames).not.toContain("build");
    expect(install?.options.map((option) => option.long)).not.toContain("--no-build");
    expect(packageCommand?.options.map((option) => option.long)).not.toContain("--no-build");
  });
});

describe("integrations install without the operations agent", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(["install", "remove"])(
    "never falls back to checkout files under the launcher for %s",
    async (action) => {
      vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
      vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
      vi.stubEnv("INIT_CWD", tmp);
      mkdirSync(join(tmp, "integration"));
      writeFileSync(
        join(tmp, "integration", "manifest.json"),
        JSON.stringify({ ...baseManifest, id: "from-operator" }),
      );
      if (action === "remove")
        writeIntegration("custom_integrations", "from-operator", {
          ...baseManifest,
          id: "from-operator",
        });
      const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(process, "exit").mockImplementation(() => {
        throw Error("refused");
      });
      const program = new Command();
      registerIntegrationsCommands(program);
      await expect(
        program.parseAsync(
          ["integrations", action, action === "install" ? "integration" : "from-operator"],
          { from: "user" },
        ),
      ).rejects.toThrow("refused");
      expect(err.mock.calls.flat().join(" ")).toMatch(/operations agent/i);
      expect(existsSync(join(tmp, "custom_integrations", "from-operator", "manifest.json"))).toBe(
        action === "remove",
      );
    },
  );

  it("packages a source from the operator's directory and prints the archive hash", async () => {
    const operator = join(tmp, "operator");
    mkdirSync(join(operator, "src-int"), { recursive: true });
    writeFileSync(
      join(operator, "src-int", "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "from-operator" }),
    );
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    vi.stubEnv("OPENMAPX_LAUNCHER_VERSION", "1");
    vi.stubEnv("INIT_CWD", operator);
    const out = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process, "exit").mockImplementation(() => {
      throw Error("refused");
    });
    const program = new Command();
    registerIntegrationsCommands(program);
    await program.parseAsync(["integrations", "package", "src-int", "--out", "bundle.tgz"], {
      from: "user",
    });
    expect(out.mock.calls.flat().join(" ")).toContain(sha256(join(operator, "bundle.tgz")));
  });

  it("resolves a local directory source against the operator's directory", async () => {
    const operator = join(tmp, "home-op");
    mkdirSync(join(operator, "src-int"), { recursive: true });
    writeFileSync(
      join(operator, "src-int", "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "from-operator" }),
    );
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    vi.stubEnv("INIT_CWD", operator);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const program = new Command();
    program.exitOverride();
    registerIntegrationsCommands(program);
    await program.parseAsync(["integrations", "install", "src-int"], { from: "user" });
    expect(existsSync(join(tmp, "custom_integrations", "from-operator", "manifest.json"))).toBe(
      true,
    );
  });
});

describe("validateIntegration", () => {
  it("passes a valid manifest", () => {
    writeIntegration("custom_integrations", "good", { ...baseManifest, id: "good" });
    const result = validateIntegration(join(tmp, "custom_integrations", "good"));
    expect(result.valid).toBe(true);
    expect(result.id).toBe("good");
  });

  it("flags missing required fields", () => {
    // Missing `domains`
    writeIntegration("custom_integrations", "broken", {
      id: "broken",
      name: "Broken",
      version: "1.0.0",
      quality: "community",
    });
    const result = validateIntegration(join(tmp, "custom_integrations", "broken"));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("domains"))).toBe(true);
  });

  it("returns an error for missing manifest", () => {
    const result = validateIntegration(join(tmp, "custom_integrations", "ghost"));
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/manifest\.json/);
  });

  it.each([
    ["missing", "missing"],
    ["directory", "directory"],
    ["oversized", "oversized"],
  ])("rejects a declared %s preview", (_label, kind) => {
    const dir = join(tmp, "custom_integrations", `bad-preview-${kind}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        id: `bad-preview-${kind}`,
        frontend: {
          layerSelector: { group: "map-details", labelKey: "example", preview: "preview.svg" },
        },
      }),
      "utf-8",
    );
    if (kind === "directory") mkdirSync(join(dir, "preview.svg"));
    if (kind === "oversized") writeFileSync(join(dir, "preview.svg"), "x".repeat(64 * 1024 + 1));

    const result = validateIntegration(dir);
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toMatch(/frontend\.layerSelector\.preview/);
  });
});

describe("installIntegration (local source)", () => {
  it("copies a local directory into custom_integrations/<id>/", async () => {
    const src = join(tmp, "src-int");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "ads-b" }),
      "utf-8",
    );
    const result = await installIntegration({ source: src, rootDir: tmp });
    expect(result.id).toBe("ads-b");
    expect(result.replaced).toBe(false);
    expect(existsSync(join(tmp, "custom_integrations", "ads-b", "manifest.json"))).toBe(true);
    expect(existsSync(join(tmp, "custom_integrations", "ads-b", "dist"))).toBe(false);
  });

  it("copies a declared static preview without building frontend code", async () => {
    const src = join(tmp, "preview-int");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        id: "preview-demo",
        frontend: {
          layerSelector: { group: "map-details", labelKey: "example", preview: "preview.svg" },
        },
      }),
      "utf-8",
    );
    writeFileSync(join(src, "preview.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');

    await installIntegration({ source: src, rootDir: tmp });
    expect(
      readFileSync(join(tmp, "custom_integrations", "preview-demo", "preview.svg"), "utf-8"),
    ).toContain("<svg");
    expect(
      existsSync(join(tmp, "custom_integrations", "preview-demo", "dist", "frontend", "index.js")),
    ).toBe(false);
  });

  it("rejects a declared missing preview before replacing an existing install", async () => {
    const src = join(tmp, "missing-preview-int");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        id: "preview-demo",
        frontend: {
          layerSelector: { group: "map-details", labelKey: "example", preview: "preview.svg" },
        },
      }),
      "utf-8",
    );
    const installed = join(tmp, "custom_integrations", "preview-demo");
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, "keep.txt"), "existing");

    await expect(installIntegration({ source: src, rootDir: tmp })).rejects.toThrow(
      /frontend\.layerSelector\.preview.*missing/,
    );
    expect(readFileSync(join(installed, "keep.txt"), "utf-8")).toBe("existing");
  });

  it("installs a web bundle and ignores unbundled UI source", async () => {
    const src = join(tmp, "frontend-int");
    mkdirSync(join(src, "dist", "web"), { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        id: "frontend-demo",
        webPlatform: "1.0",
        frontend: { entry: "dist/web/index.mjs", mapLayer: true },
      }),
      "utf-8",
    );
    writeFileSync(join(src, "dist", "web", "index.mjs"), "export default {};", "utf-8");
    writeFileSync(
      join(src, "map-layer.tsx"),
      "export default function MapLayer() { return null; }",
      "utf-8",
    );

    await installIntegration({ source: src, rootDir: tmp });

    const installed = join(tmp, "custom_integrations", "frontend-demo");
    expect(readFileSync(join(installed, "dist", "web", "index.mjs"), "utf-8")).toBe(
      "export default {};",
    );
  });

  it("refuses a web entry that is a symbolic link, even where links are kept", async () => {
    const src = join(tmp, "linked-web-int");
    mkdirSync(join(src, "dist", "web"), { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        id: "linked-web",
        webPlatform: "1.0",
        frontend: { entry: "dist/web/index.mjs", mapLayer: true },
      }),
      "utf-8",
    );
    writeFileSync(join(src, "bundle.mjs"), "export default {};", "utf-8");
    symlinkSync("../../bundle.mjs", join(src, "dist", "web", "index.mjs"));

    await expect(installIntegration({ source: src, rootDir: tmp })).rejects.toThrow(
      /dist\/web\/index\.mjs is not a regular file/,
    );
    expect(existsSync(join(tmp, "custom_integrations", "linked-web"))).toBe(false);
  });

  it.each([
    { label: "a symbolic link", link: true },
    { label: "a regular file", link: false },
  ])("refuses a local source whose dist/web is $label", async ({ link }) => {
    const src = join(tmp, "odd-web-int");
    mkdirSync(join(src, "dist"), { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "odd-web" }),
      "utf-8",
    );
    if (link) {
      mkdirSync(join(src, "build"));
      writeFileSync(join(src, "build", "chunk.mjs"), "export {};", "utf-8");
      symlinkSync("../build", join(src, "dist", "web"), "dir");
    } else {
      writeFileSync(join(src, "dist", "web"), "export {};", "utf-8");
    }

    await expect(installIntegration({ source: src, rootDir: tmp })).rejects.toThrow(
      link ? /link|dist\/web is not a directory/ : /dist\/web is not a directory/,
    );
    expect(existsSync(join(tmp, "custom_integrations", "odd-web"))).toBe(false);
  });

  it.each(EXTRA_WEB_FILES)("refuses $label beside the web entry", async ({ path, named }) => {
    const src = join(tmp, "extra-web-int");
    mkdirSync(join(src, "dist", "web"), { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        id: "extra-web",
        webPlatform: "1.0",
        frontend: { entry: "dist/web/index.mjs", mapLayer: true },
      }),
      "utf-8",
    );
    writeFileSync(join(src, "dist", "web", "index.mjs"), "export default {};", "utf-8");
    mkdirSync(join(src, path, ".."), { recursive: true });
    writeFileSync(join(src, path), "export {};", "utf-8");

    await expect(installIntegration({ source: src, rootDir: tmp })).rejects.toThrow(
      extraWebFileRefusal(named),
    );
    expect(existsSync(join(tmp, "custom_integrations", "extra-web"))).toBe(false);
  });

  it("refuses a source logo the local directory does not hold", async () => {
    const src = join(tmp, "missing-logo-int");
    mkdirSync(join(src, "assets"), { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "local-logo", ...logoSources("assets/logo.svg") }),
      "utf-8",
    );

    await expect(installIntegration({ source: src, rootDir: tmp })).rejects.toThrow(
      /Data source acme-feed declares logoAsset assets\/logo\.svg but the file is missing/,
    );
    expect(existsSync(join(tmp, "custom_integrations", "local-logo"))).toBe(false);
  });

  it("rejects unbundled backend source in a local directory", async () => {
    const src = join(tmp, "backend-int");
    mkdirSync(join(src, "dist", "backend"), { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        id: "backend-demo",
        backend: { routes: true, entry: "dist/backend/index.mjs" },
      }),
      "utf-8",
    );
    writeFileSync(join(src, "dist", "backend", "index.mjs"), "export default {};", "utf-8");
    writeFileSync(
      join(src, "index.ts"),
      [
        'import type { IntegrationContext } from "@openmapx/core";',
        'import { message } from "./message.js";',
        "export function setup(ctx: IntegrationContext) {",
        '  ctx.registerRoute("GET", "/message", (_req, reply) => reply.send({ message }));',
        "}",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(join(src, "message.ts"), 'export const message = "hello";', "utf-8");

    await expect(installIntegration({ source: src, rootDir: tmp })).rejects.toThrow(
      /Unbundled backend source/,
    );
    expect(existsSync(join(tmp, "custom_integrations", "backend-demo"))).toBe(false);
  });

  it("replaces an existing install", async () => {
    const src = join(tmp, "src-int");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "ads-b", version: "2.0.0" }),
      "utf-8",
    );

    // Pre-existing install
    mkdirSync(join(tmp, "custom_integrations", "ads-b"), { recursive: true });
    writeFileSync(
      join(tmp, "custom_integrations", "ads-b", "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "ads-b", version: "1.0.0" }),
      "utf-8",
    );

    const result = await installIntegration({ source: src, rootDir: tmp });
    expect(result.replaced).toBe(true);
    const manifest = JSON.parse(
      readFileSync(join(tmp, "custom_integrations", "ads-b", "manifest.json"), "utf-8"),
    ) as { version: string };
    expect(manifest.version).toBe("2.0.0");
  });

  it("rejects a source without a manifest", async () => {
    const src = join(tmp, "no-manifest");
    mkdirSync(src, { recursive: true });
    await expect(installIntegration({ source: src, rootDir: tmp })).rejects.toThrow(
      /manifest\.json/,
    );
  });

  it("rejects a manifest that fails validation", async () => {
    const src = join(tmp, "bad");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ id: "bad", name: "Bad", version: "1.0.0", quality: "community" }),
      "utf-8",
    );
    await expect(installIntegration({ source: src, rootDir: tmp })).rejects.toThrow(
      /Manifest validation failed/,
    );
    // Did NOT leave a partial install behind
    expect(existsSync(join(tmp, "custom_integrations", "bad"))).toBe(false);
  });

  it("rejects a non-existent local path that's not a github: spec", async () => {
    await expect(
      installIntegration({ source: "/this/path/does/not/exist", rootDir: tmp }),
    ).rejects.toThrow(/not.*existing local directory/);
  });

  /** A local source directory holding `files` beside a manifest extended by `manifest`. */
  function localSource(
    id: string,
    manifest: Record<string, unknown>,
    files: Record<string, string>,
  ): string {
    const src = join(tmp, `${id}-src`);
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id, ...manifest }),
      "utf-8",
    );
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(join(src, path, ".."), { recursive: true });
      writeFileSync(join(src, path), contents, "utf-8");
    }
    return src;
  }

  async function expectLocalRejection(src: string, id: string, message: RegExp | string) {
    await expect(installIntegration({ source: src, rootDir: tmp })).rejects.toThrow(message);
    expect(existsSync(join(tmp, "custom_integrations", id))).toBe(false);
  }

  it("rejects a backend bundle larger than the archive layout admits", async () => {
    const src = localSource(
      "oversized-bundle",
      { backend: { entry: "dist/backend/index.mjs" } },
      { "dist/backend/index.mjs": "" },
    );
    truncateSync(join(src, "dist", "backend", "index.mjs"), 32 * 1024 * 1024 + 1);
    await expectLocalRejection(
      src,
      "oversized-bundle",
      "dist/backend/index.mjs exceeds 33554432 bytes",
    );
  });

  it("rejects migrations the manifest does not declare", async () => {
    const src = localSource(
      "undeclared-migrations",
      {},
      { "migrations/0001_init.sql": "select 1;" },
    );
    await expectLocalRejection(
      src,
      "undeclared-migrations",
      "migrations/ is present but the manifest does not declare database.migrations",
    );
  });

  it("rejects declared migrations when migrations/ holds none", async () => {
    const src = localSource("empty-migrations", { database: { migrations: true } }, {});
    mkdirSync(join(src, "migrations"));
    await expectLocalRejection(
      src,
      "empty-migrations",
      "Manifest declares database.migrations but migrations/ holds no migration file",
    );
  });

  it("rejects a directory with more asset files than the archive layout admits", async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 513; index++) files[`assets/icon-${index}.svg`] = "<svg/>";
    const src = localSource("too-many-assets", {}, files);
    await expectLocalRejection(src, "too-many-assets", "Artifact holds more than 512 asset files");
  });

  it("rejects a directory with an asset larger than the archive layout admits", async () => {
    const src = localSource("oversized-asset", {}, { "assets/tiles/big.bin": "" });
    truncateSync(join(src, "assets", "tiles", "big.bin"), 8 * 1024 * 1024 + 1);
    await expectLocalRejection(
      src,
      "oversized-asset",
      "Artifact file assets/tiles/big.bin exceeds its 8388608-byte limit",
    );
  });
});

describe("installIntegration (artifact source)", () => {
  it("accepts exactly 4,096 tar headers without materializing metadata entries", async () => {
    const id = "header-boundary-artifact";
    const artifact = join(tmp, `${id}.tar.gz`);
    const metadataHeaders = Array.from<TarFixtureEntry>({ length: 4095 }).fill({
      name: "GlobalHead",
      type: "g",
    });
    writeTarFixture(artifact, [...metadataHeaders, manifestTarEntry(id)]);

    await installIntegration({ source: artifact, sourceKind: "artifact", rootDir: tmp });

    expect(existsSync(join(tmp, "custom_integrations", id, "manifest.json"))).toBe(true);
  });

  it("rejects a 4,097th tar header and leaves no extracted tree", async () => {
    const id = "header-limit-artifact";
    const artifact = join(tmp, `${id}.tar.gz`);
    const metadataHeaders = Array.from<TarFixtureEntry>({ length: 4096 }).fill({
      name: "GlobalHead",
      type: "g",
    });
    writeTarFixture(artifact, [...metadataHeaders, manifestTarEntry(id)]);

    await expectArtifactRejection(artifact, id, /tar header limit.*4,096/i);
  });

  it("accepts materializable archive paths and PAX records at their structural boundaries", async () => {
    const id = "structure-boundary-artifact";
    const artifact = join(tmp, `${id}.tar.gz`);
    const pathAtDepthLimit = Array.from({ length: 32 }, (_, index) => `d${index}`).join("/");
    const pathAtComponentLimit = "c".repeat(255);
    const paxAtRecordLimit = Buffer.concat([
      ...Array.from({ length: 255 }, (_, index) => paxRecord(`key${index}`, "value")),
      paxRecord("comment", "record 256"),
    ]);
    expect(pathAtDepthLimit.split("/")).toHaveLength(32);
    expect(Buffer.byteLength(pathAtComponentLimit)).toBe(255);

    writeTarFixture(artifact, [
      manifestTarEntry(id),
      { name: "PaxHeader", type: "x", data: paxRecord("path", pathAtDepthLimit) },
      { name: "depth-limit", data: "depth boundary" },
      { name: "PaxHeader", type: "x", data: paxRecord("path", pathAtComponentLimit) },
      { name: "component-limit", data: "component boundary" },
      { name: "PaxHeader", type: "x", data: paxAtRecordLimit },
      { name: "pax-limit.txt", data: "record boundary" },
    ]);

    await installIntegration({ source: artifact, sourceKind: "artifact", rootDir: tmp });

    const installed = join(tmp, "custom_integrations", id);
    expect(readFileSync(join(installed, pathAtDepthLimit), "utf-8")).toBe("depth boundary");
    expect(readFileSync(join(installed, pathAtComponentLimit), "utf-8")).toBe("component boundary");
    expect(readFileSync(join(installed, "pax-limit.txt"), "utf-8")).toBe("record boundary");
  });

  it("accepts a 1,024-byte resolved path during structural validation", async () => {
    const id = "path-byte-boundary-artifact";
    const artifact = join(tmp, `${id}.tar.gz`);
    const pathAtByteLimit = Array.from({ length: 5 }, () => "a".repeat(204)).join("/");
    expect(Buffer.byteLength(pathAtByteLimit)).toBe(1024);
    writeTarFixture(artifact, [
      manifestTarEntry(id),
      { name: "PaxHeader", type: "x", data: paxRecord("path", pathAtByteLimit) },
      { name: "unsupported", type: "7" },
    ]);

    await expectArtifactRejection(artifact, id, /Unsupported artifact entry type '7'/);
  });

  it.each([
    {
      id: "bytes",
      label: "a PAX-resolved path over 1,024 bytes",
      key: "path",
      value: Array.from({ length: 6 }, () => "a".repeat(204)).join("/"),
      entry: { name: "byte-limit", data: "x" } satisfies TarFixtureEntry,
      message: /artifact path.*1,024 UTF-8 bytes/i,
    },
    {
      id: "depth",
      label: "a path with 33 components",
      key: "path",
      value: Array.from({ length: 33 }, () => "a").join("/"),
      entry: { name: "depth-limit", data: "x" } satisfies TarFixtureEntry,
      message: /artifact path.*32 components/i,
    },
    {
      id: "component",
      label: "a path component over 255 bytes",
      key: "path",
      value: "a".repeat(256),
      entry: { name: "component-limit", data: "x" } satisfies TarFixtureEntry,
      message: /artifact path component.*255 UTF-8 bytes/i,
    },
    {
      id: "link-depth",
      label: "a link target with 33 components",
      key: "linkpath",
      value: Array.from({ length: 33 }, () => "target").join("/"),
      entry: { name: "linked", type: "2", linkName: "fallback" } satisfies TarFixtureEntry,
      message: /artifact link target.*32 components/i,
    },
  ])("rejects $label before installation", async ({ id: suffix, key, value, entry, message }) => {
    const id = `path-limit-artifact-${suffix}`;
    const artifact = join(tmp, `${id}.tar.gz`);
    writeTarFixture(artifact, [
      manifestTarEntry(id),
      { name: "PaxHeader", type: "x", data: paxRecord(key, value) },
      entry,
    ]);

    await expectArtifactRejection(artifact, id, message);
  });

  it("rejects more than 256 records in one PAX payload", async () => {
    const id = "pax-record-limit-artifact";
    const artifact = join(tmp, `${id}.tar.gz`);
    const records = Buffer.concat(
      Array.from({ length: 257 }, (_, index) => paxRecord(`key${index}`, "value")),
    );
    writeTarFixture(artifact, [
      manifestTarEntry(id),
      { name: "PaxHeader", type: "x", data: records },
      { name: "payload.txt", data: "x" },
    ]);

    await expectArtifactRejection(artifact, id, /PAX payload.*256 records/i);
  });

  it.each([
    {
      id: "truncated",
      label: "truncated payload bytes",
      claimedSize: 10,
      data: "abc",
      message: /tar payload.*truncated/i,
    },
    {
      id: "padding",
      label: "missing payload padding",
      claimedSize: 3,
      data: "abc",
      message: /tar payload.*padding/i,
    },
  ])("rejects $label", async ({ id: suffix, claimedSize, data, message }) => {
    const id = `payload-bounds-artifact-${suffix}`;
    const artifact = join(tmp, `${id}.tar.gz`);
    writeTarFixture(
      artifact,
      [manifestTarEntry(id), { name: "payload.txt", data, claimedSize, omitPadding: true }],
      { endBlocks: false },
    );

    await expectArtifactRejection(artifact, id, message);
  });

  it("rejects a trailing partial tar header", async () => {
    const id = "partial-header-artifact";
    const artifact = join(tmp, `${id}.tar.gz`);
    writeFileSync(
      artifact,
      gzipSync(Buffer.concat([tarFixtureEntry(manifestTarEntry(id)), Buffer.from([1])])),
    );

    await expectArtifactRejection(artifact, id, /partial tar header/i);
  });

  it.each([
    {
      id: "length",
      label: "a PAX record whose declared length omits its newline",
      payload: Buffer.from("8 path=a\n"),
    },
    {
      id: "trailing",
      label: "unterminated trailing PAX data",
      payload: Buffer.from("9 path=a\nx"),
    },
    {
      id: "non-decimal-length",
      label: "a PAX record with a non-decimal length",
      payload: Buffer.from("11x path=a\n"),
    },
  ])("rejects $label", async ({ id: suffix, payload }) => {
    const id = `malformed-pax-artifact-${suffix}`;
    const artifact = join(tmp, `${id}.tar.gz`);
    writeTarFixture(artifact, [
      manifestTarEntry(id),
      { name: "PaxHeader", type: "x", data: payload },
      { name: "payload.txt", data: "x" },
    ]);

    await expectArtifactRejection(artifact, id, /invalid PAX|PAX payload/i);
  });

  it("rejects the retired dist/frontend/index.js path", async () => {
    const src = join(tmp, "artifact-src");
    mkdirSync(join(src, "dist", "frontend"), { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        id: "artifact-demo",
      }),
      "utf-8",
    );
    writeFileSync(
      join(src, "dist", "frontend", "index.js"),
      "window.__openmapx_integrations=[];",
      "utf-8",
    );
    const artifact = join(tmp, "artifact-demo.tar.gz");
    writeTarGz(src, artifact);

    await expect(
      installIntegration({
        source: artifact,
        sourceKind: "artifact",
        artifactSha256: sha256(artifact),
        rootDir: tmp,
      }),
    ).rejects.toThrow(/dist\/frontend\/index\.js is not supported; build dist\/web\/index\.mjs/);
    expect(existsSync(join(tmp, "custom_integrations", "artifact-demo"))).toBe(false);
  });

  it("extracts artifact entries that use tar long-path metadata", async () => {
    const src = join(tmp, "long-path-artifact-src");
    const longFileName = `${"a".repeat(120)}.txt`;
    mkdirSync(join(src, "assets"), { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "long-path-artifact" }),
      "utf-8",
    );
    writeFileSync(join(src, "assets", longFileName), "hello");
    const artifact = join(tmp, "long-path-artifact.tar.gz");
    writeTarGz(src, artifact);

    await installIntegration({
      source: artifact,
      sourceKind: "artifact",
      rootDir: tmp,
    });

    expect(
      existsSync(join(tmp, "custom_integrations", "long-path-artifact", "assets", longFileName)),
    ).toBe(true);
  });

  it("rejects internal symlinks under the shared regular-file-only archive policy", async () => {
    const src = join(tmp, "symlink-artifact-src");
    const targetDir = join(src, "assets", "real");
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "symlink-artifact" }),
      "utf-8",
    );
    writeFileSync(join(targetDir, "data.json"), '{ "ok": true }', "utf-8");
    symlinkSync("real", join(src, "assets", "linked"), "dir");
    const artifact = join(tmp, "symlink-artifact.tar.gz");
    writeTarGz(src, artifact);

    await expectArtifactRejection(
      artifact,
      "symlink-artifact",
      /Unsupported artifact entry type '2'/,
    );
  });

  it("rejects artifacts that ship a node_modules directory", async () => {
    const src = join(tmp, "node-modules-artifact-src");
    mkdirSync(join(src, "node_modules", "pkg"), { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "node-modules-artifact" }),
      "utf-8",
    );
    writeFileSync(join(src, "node_modules", "pkg", "index.js"), "module.exports = {};");
    const artifact = join(tmp, "node-modules-artifact.tar.gz");
    writeTarGz(src, artifact);

    await expect(
      installIntegration({ source: artifact, sourceKind: "artifact", rootDir: tmp }),
    ).rejects.toThrow(/must not ship a node_modules/);
    expect(existsSync(join(tmp, "custom_integrations", "node-modules-artifact"))).toBe(false);
  });

  it("rejects artifacts whose extracted tar exceeds the artifact byte limit", async () => {
    const src = join(tmp, "oversized-artifact-src");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "oversized-artifact" }),
      "utf-8",
    );
    writeFileSync(join(src, "payload.txt"), "a".repeat(64 * 1024), "utf-8");
    const artifact = join(tmp, "oversized-artifact.tar.gz");
    writeTarGz(src, artifact);

    expect(statSync(artifact).size).toBeLessThan(4096);
    await expect(
      installIntegration({
        source: artifact,
        sourceKind: "artifact",
        rootDir: tmp,
        maxArtifactBytes: 4096,
      }),
    ).rejects.toThrow(/extracted size exceeds max/);
    expect(existsSync(join(tmp, "custom_integrations", "oversized-artifact"))).toBe(false);
  });

  it("rejects a manifest that declares a slot without frontend.entry", async () => {
    const src = join(tmp, "broken-artifact-src");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        id: "broken-artifact",
        frontend: { legend: true },
      }),
      "utf-8",
    );
    const artifact = join(tmp, "broken-artifact.tar.gz");
    writeTarGz(src, artifact);

    await expect(
      installIntegration({ source: artifact, sourceKind: "artifact", rootDir: tmp }),
    ).rejects.toThrow(/manifest\.frontend\.entry: required/);
    expect(existsSync(join(tmp, "custom_integrations", "broken-artifact"))).toBe(false);
  });

  /** An artifact holding `files` beside a manifest extended by `manifest`. */
  function backendArtifact(
    id: string,
    manifest: Record<string, unknown>,
    files: Record<string, string>,
  ): string {
    const src = join(tmp, `${id}-src`);
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id, ...manifest }),
      "utf-8",
    );
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(join(src, path, ".."), { recursive: true });
      writeFileSync(join(src, path), contents, "utf-8");
    }
    const artifact = join(tmp, `${id}.tar.gz`);
    writeTarGz(src, artifact);
    return artifact;
  }
  const declaredBackend = {
    backend: { entry: "dist/backend/index.mjs" },
    database: { migrations: true },
  };

  it("installs an artifact with a declared backend bundle", async () => {
    const artifact = backendArtifact("backend-artifact", declaredBackend, {
      "dist/backend/index.mjs": "export default { setup() {} };",
      "migrations/0001_init.sql": "create table t (id int);",
      "migrations/0002_index.sql": "create index on t (id);",
      "assets/icons/pin.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
    });

    await installIntegration({ source: artifact, sourceKind: "artifact", rootDir: tmp });

    const installed = join(tmp, "custom_integrations", "backend-artifact");
    expect(readFileSync(join(installed, "dist", "backend", "index.mjs"), "utf-8")).toContain(
      "setup",
    );
    expect(readdirSync(join(installed, "migrations")).sort()).toEqual([
      "0001_init.sql",
      "0002_index.sql",
    ]);
    expect(existsSync(join(installed, "assets", "icons", "pin.svg"))).toBe(true);
  });

  it("rejects a bundle the manifest does not declare", async () => {
    const artifact = backendArtifact(
      "undeclared-backend",
      {},
      { "dist/backend/index.mjs": "export default {};" },
    );
    await expectArtifactRejection(
      artifact,
      "undeclared-backend",
      /does not declare backend\.entry/,
    );
  });

  it.each(["dist/backend/binding.node", "assets/a/b/c/x.NODE"])(
    "rejects a native add-on at %s",
    async (addOn) => {
      const artifact = backendArtifact("native-addon", declaredBackend, {
        "dist/backend/index.mjs": "export default {};",
        [addOn]: "\u007fELF",
        "migrations/0001_init.sql": "select 1;",
      });
      await expectArtifactRejection(artifact, "native-addon", /Native add-ons/);
    },
  );

  it("rejects migrations that skip a number", async () => {
    const artifact = backendArtifact("skipped-migration", declaredBackend, {
      "dist/backend/index.mjs": "export default {};",
      "migrations/0001_init.sql": "select 1;",
      "migrations/0003_later.sql": "select 3;",
    });
    await expectArtifactRejection(
      artifact,
      "skipped-migration",
      /numbered from 0001 without gaps: expected 0002, found 0003/,
    );
  });

  const declaredWeb = {
    webPlatform: "1.0",
    frontend: { entry: "dist/web/index.mjs", mapControl: true },
  };

  it("installs an artifact that ships its source logo", async () => {
    const artifact = backendArtifact("shipped-logo", logoSources("assets/brand/logo.svg"), {
      "assets/brand/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
    });
    await installIntegration({ source: artifact, sourceKind: "artifact", rootDir: tmp });
    expect(
      existsSync(join(tmp, "custom_integrations", "shipped-logo", "assets", "brand", "logo.svg")),
    ).toBe(true);
  });

  it("rejects a source logo the artifact does not ship", async () => {
    const artifact = backendArtifact("missing-logo", logoSources("assets/brand/logo.svg"), {
      "assets/other.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
    });
    await expectArtifactRejection(
      artifact,
      "missing-logo",
      /Data source acme-feed declares logoAsset assets\/brand\/logo\.svg but the file is missing/,
    );
  });

  it("rejects an asset path longer than the file route serves", async () => {
    const path = `assets/${`${"a".repeat(99)}/`.repeat(5)}bb.svg`;
    const artifact = backendArtifact("long-asset", {}, { [path]: "<svg/>" });
    await expectArtifactRejection(artifact, "long-asset", /is longer than 512 characters/);
  });

  it("installs an artifact with a declared web bundle and its messages", async () => {
    const artifact = backendArtifact("web-artifact", declaredWeb, {
      "dist/web/index.mjs": "export default { mapControl() { return null; } };",
      "messages/en.json": '{ "label": "Report", "dialog": { "title": "New report" } }',
      "messages/pt-br.json": '{ "label": "Relatar" }',
    });

    await installIntegration({ source: artifact, sourceKind: "artifact", rootDir: tmp });

    const installed = join(tmp, "custom_integrations", "web-artifact");
    expect(readFileSync(join(installed, "dist", "web", "index.mjs"), "utf-8")).toContain(
      "mapControl",
    );
    expect(readdirSync(join(installed, "messages")).sort()).toEqual(["en.json", "pt-br.json"]);
  });

  it("rejects a web bundle the manifest does not declare", async () => {
    const artifact = backendArtifact(
      "undeclared-web",
      {},
      { "dist/web/index.mjs": "export default {};" },
    );
    await expectArtifactRejection(
      artifact,
      "undeclared-web",
      /dist\/web\/index\.mjs is present but the manifest does not declare frontend\.entry/,
    );
  });

  it("rejects a declared web bundle that is missing", async () => {
    const artifact = backendArtifact("missing-web", declaredWeb, {});
    await expectArtifactRejection(
      artifact,
      "missing-web",
      /Manifest declares frontend\.entry but dist\/web\/index\.mjs is missing/,
    );
  });

  it.each([
    { slot: "mapLayer", frontend: { mapLayer: true } },
    { slot: "legend", frontend: { legend: true } },
    { slot: "panel", frontend: { panel: {} } },
    { slot: "mapControl", frontend: { mapControl: true } },
  ])("rejects a declared $slot without frontend.entry", async ({ frontend }) => {
    const artifact = backendArtifact("slot-without-entry", { frontend }, {});
    await expectArtifactRejection(
      artifact,
      "slot-without-entry",
      /manifest\.frontend\.entry: required when the manifest declares mapLayer, legend, panel or mapControl/,
    );
  });

  it("rejects a web bundle over its size limit", async () => {
    const src = join(tmp, "large-web-src");
    mkdirSync(join(src, "dist", "web"), { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "large-web", ...declaredWeb }),
      "utf-8",
    );
    // Written, not truncated: tar would store a sparse file, which an install refuses first.
    writeFileSync(join(src, "dist", "web", "index.mjs"), Buffer.alloc(16 * 1024 * 1024 + 1));
    const artifact = join(tmp, "large-web.tar.gz");
    writeTarGz(src, artifact);

    await expectArtifactRejection(
      artifact,
      "large-web",
      new RegExp(`dist/web/index\\.mjs exceeds ${16 * 1024 * 1024} bytes`),
    );
  });

  it("rejects a message file with an invalid name", async () => {
    const artifact = backendArtifact("bad-message-name", declaredWeb, {
      "dist/web/index.mjs": "export default {};",
      "messages/EN.json": '{ "label": "Report" }',
    });
    await expectArtifactRejection(artifact, "bad-message-name", /messages\/EN\.json/);
  });

  it("rejects more message files than the limit", async () => {
    const files: Record<string, string> = { "dist/web/index.mjs": "export default {};" };
    for (let index = 0; index <= 100; index++) files[`messages/l${index}.json`] = "{}";
    const artifact = backendArtifact("many-messages", declaredWeb, files);
    await expectArtifactRejection(artifact, "many-messages", /more than 100 message files/);
  });

  it("rejects a message file over its size limit", async () => {
    const artifact = backendArtifact("large-message", declaredWeb, {
      "dist/web/index.mjs": "export default {};",
      "messages/en.json": JSON.stringify({ label: "x".repeat(256 * 1024) }),
    });
    await expectArtifactRejection(
      artifact,
      "large-message",
      new RegExp(`messages/en\\.json exceeds ${256 * 1024} bytes`),
    );
  });

  it("rejects a message file the web app could not read", async () => {
    const artifact = backendArtifact("dotted-message", declaredWeb, {
      "dist/web/index.mjs": "export default {};",
      "messages/en.json": '{ "dialog.title": "New report" }',
    });
    await expectArtifactRejection(
      artifact,
      "dotted-message",
      /messages\/en\.json: the key "dialog\.title" contains a dot/,
    );
  });

  it("rejects a web entry linked inside the archive", async () => {
    const id = "linked-web-artifact";
    const artifact = join(tmp, `${id}.tar.gz`);
    writeTarFixture(artifact, [
      {
        name: "manifest.json",
        data: JSON.stringify({ ...baseManifest, id, ...declaredWeb }),
      },
      { name: "bundle.mjs", data: "export default {};" },
      { name: "dist/web/index.mjs", type: "2", linkName: "../../bundle.mjs" },
    ]);
    await expectArtifactRejection(artifact, id, /Unsupported artifact entry type '2'/);
  });

  it.each(EXTRA_WEB_FILES)("rejects $label beside the web entry", async ({ path, named }) => {
    const artifact = backendArtifact("extra-web-artifact", declaredWeb, {
      "dist/web/index.mjs": "export default {};",
      [path]: "export {};",
    });
    await expectArtifactRejection(artifact, "extra-web-artifact", extraWebFileRefusal(named));
  });

  it("rejects a code chunk below dist/web without a web entry", async () => {
    const artifact = backendArtifact("chunk-only", {}, { "dist/web/chunk.mjs": "export {};" });
    await expectArtifactRejection(
      artifact,
      "chunk-only",
      extraWebFileRefusal("dist/web/chunk.mjs"),
    );
  });

  it("installs an artifact whose messages directory holds a dot-file", async () => {
    const artifact = backendArtifact("dotfile-messages", declaredWeb, {
      "dist/web/index.mjs": "export default {};",
      "messages/en.json": '{ "label": "Report" }',
      "messages/.DS_Store": "\u0000\u0001",
    });
    await installIntegration({ source: artifact, sourceKind: "artifact", rootDir: tmp });
    expect(existsSync(join(tmp, "custom_integrations", "dotfile-messages", "messages"))).toBe(true);
  });

  it("rejects obsolete executable-bundle metadata", async () => {
    const src = join(tmp, "bad-checksum-artifact-src");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        id: "bad-checksum-artifact",
        frontend: {
          layerSelector: { group: "map-details", labelKey: "example", preview: "preview.svg" },
        },
      }),
      "utf-8",
    );
    writeFileSync(join(src, "preview.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>', "utf-8");
    writeFileSync(
      join(src, "openmapx-artifact.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "bad-checksum-artifact",
        platformVersion: "1.0.0",
        builtAt: new Date().toISOString(),
        bundles: {
          preview: {
            path: "preview.svg",
            sha256: "0".repeat(64),
          },
        },
      }),
      "utf-8",
    );
    const artifact = join(tmp, "bad-checksum-artifact.tar.gz");
    writeTarGz(src, artifact);

    await expect(
      installIntegration({ source: artifact, sourceKind: "artifact", rootDir: tmp }),
    ).rejects.toThrow(/invalid shape/);
    expect(existsSync(join(tmp, "custom_integrations", "bad-checksum-artifact"))).toBe(false);
  });
});

describe("packageIntegration", () => {
  /** A source tree whose manifest declares a web bundle with a legend. */
  function webSource(id: string): string {
    const src = join(tmp, `${id}-src`);
    mkdirSync(join(src, "dist", "web"), { recursive: true });
    mkdirSync(join(src, "messages"), { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        id,
        webPlatform: "1.0",
        frontend: { entry: "dist/web/index.mjs", legend: true },
      }),
      "utf-8",
    );
    return src;
  }

  it("packages a declared web bundle and its messages", async () => {
    const src = webSource("package-demo");
    writeFileSync(join(src, "dist", "web", "index.mjs"), "export default {};", "utf-8");
    writeFileSync(join(src, "messages", "en.json"), '{ "legend": "Legend" }', "utf-8");
    writeFileSync(
      join(src, "legend.tsx"),
      "export default function Legend() { return null; }",
      "utf-8",
    );
    const artifact = join(tmp, "package-demo.tar.gz");
    const result = await packageIntegration({ rootDir: tmp, source: src, outFile: artifact });

    expect(result.files).toContain("dist/web/index.mjs");
    expect(result.files).toContain("messages/en.json");
    expect(result.files).not.toContain("legend.tsx");
    const listing = spawnSync("tar", ["-tzf", artifact], { encoding: "utf-8" }).stdout;
    expect(listing).toContain("dist/web/index.mjs");
    expect(listing).toContain("messages/en.json");
    expect(listing).not.toContain("legend.tsx");

    await installIntegration({ rootDir: tmp, source: artifact, sourceKind: "artifact" });
    const installed = join(tmp, "custom_integrations", "package-demo");
    expect(readFileSync(join(installed, "dist", "web", "index.mjs"), "utf-8")).toBe(
      "export default {};",
    );
  });

  /** A source tree whose one data source declares the logo `logoAsset`. */
  function logoSource(id: string, logoAsset: string): string {
    const src = join(tmp, `${id}-src`);
    mkdirSync(join(src, "assets"), { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id, ...logoSources(logoAsset) }),
      "utf-8",
    );
    return src;
  }

  it("refuses to package a source logo the tree does not hold", async () => {
    const src = logoSource("package-missing-logo", "assets/logo.svg");
    await expect(
      packageIntegration({ rootDir: tmp, source: src, outFile: join(tmp, "missing-logo.tar.gz") }),
    ).rejects.toThrow(
      /Data source acme-feed declares logoAsset assets\/logo\.svg but the file is missing/,
    );
  });

  it.each([
    { label: "the file", link: "assets/logo.svg", target: "../real.svg", logo: "assets/logo.svg" },
    { label: "a parent", link: "assets/brand", target: "../real", logo: "assets/brand/logo.svg" },
  ])("refuses to package a source logo reached through a link at $label", async (linked) => {
    const src = logoSource("package-linked-logo", linked.logo);
    mkdirSync(join(src, "real"), { recursive: true });
    writeFileSync(join(src, "real.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>', "utf-8");
    writeFileSync(join(src, "real", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    symlinkSync(linked.target, join(src, linked.link));
    await expect(
      packageIntegration({ rootDir: tmp, source: src, outFile: join(tmp, "linked-logo.tar.gz") }),
    ).rejects.toThrow(
      new RegExp(
        `Data source acme-feed logoAsset ${linked.logo.replaceAll(".", "\\.")} is not a regular file`,
      ),
    );
  });

  it("refuses to package a source logo that is hard-linked", async () => {
    const src = logoSource("package-hard-linked-logo", "assets/logo.svg");
    writeFileSync(join(src, "assets", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    linkSync(join(src, "assets", "logo.svg"), join(src, "logo-copy.svg"));
    await expect(
      packageIntegration({ rootDir: tmp, source: src, outFile: join(tmp, "hard-logo.tar.gz") }),
    ).rejects.toThrow(
      /Data source acme-feed logoAsset assets\/logo\.svg is hard-linked, and packaging takes no hard-linked file/,
    );
  });

  it("refuses to package an asset path longer than the file route serves", async () => {
    const src = logoSource("package-long-asset", "assets/logo.svg");
    writeFileSync(join(src, "assets", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const directory = join(src, "assets", ...Array.from({ length: 5 }, () => "a".repeat(99)));
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "bb.svg"), "<svg/>");
    await expect(
      packageIntegration({ rootDir: tmp, source: src, outFile: join(tmp, "long-asset.tar.gz") }),
    ).rejects.toThrow(/is longer than 512 characters/);
  });

  it("packages a source logo the tree holds", async () => {
    const src = logoSource("package-logo", "assets/logo.svg");
    writeFileSync(join(src, "assets", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const artifact = join(tmp, "package-logo.tar.gz");
    await packageIntegration({ rootDir: tmp, source: src, outFile: artifact });
    const listing = spawnSync("tar", ["-tzf", artifact], { encoding: "utf-8" }).stdout;
    expect(listing).toContain("assets/logo.svg");
  });

  it("refuses to package a web entry that is a symbolic link", async () => {
    const src = webSource("package-linked");
    writeFileSync(join(src, "bundle.mjs"), "export default {};", "utf-8");
    symlinkSync("../../bundle.mjs", join(src, "dist", "web", "index.mjs"));
    await expect(
      packageIntegration({ rootDir: tmp, source: src, outFile: join(tmp, "linked.tar.gz") }),
    ).rejects.toThrow(/dist\/web\/index\.mjs is not a regular file/);
  });

  it("refuses to package a dist/web that is a symbolic link instead of following it", async () => {
    const src = webSource("package-linked-web");
    rmSync(join(src, "dist", "web"), { recursive: true });
    mkdirSync(join(src, "build"), { recursive: true });
    writeFileSync(join(src, "build", "index.mjs"), "export default {};", "utf-8");
    writeFileSync(join(src, "build", "chunk.mjs"), "export {};", "utf-8");
    symlinkSync("../build", join(src, "dist", "web"), "dir");
    await expect(
      packageIntegration({ rootDir: tmp, source: src, outFile: join(tmp, "linked-web.tar.gz") }),
    ).rejects.toThrow(/dist\/web is not a directory/);
  });

  it("refuses to package a dist/web that is a regular file", async () => {
    const src = webSource("package-file-web");
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "package-file-web" }),
      "utf-8",
    );
    rmSync(join(src, "dist", "web"), { recursive: true });
    writeFileSync(join(src, "dist", "web"), "export default {};", "utf-8");
    await expect(
      packageIntegration({ rootDir: tmp, source: src, outFile: join(tmp, "file-web.tar.gz") }),
    ).rejects.toThrow(/dist\/web is not a directory/);
  });

  it.each([
    { label: "invalid JSON", contents: Buffer.from('{ "legend": '), reason: /not valid JSON/ },
    {
      label: "not UTF-8",
      contents: Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]),
      reason: /not UTF-8/,
    },
    {
      label: "not an object of strings",
      contents: Buffer.from('{ "legend": 3 }'),
      reason: /the value at "legend" is not a string/,
    },
    {
      label: "a reserved key",
      contents: Buffer.from('{ "__proto__": "x" }'),
      reason: /the key "__proto__" is reserved/,
    },
  ])("refuses to package a message file that is $label", async ({ contents, reason }) => {
    const src = webSource("package-bad-message");
    writeFileSync(join(src, "dist", "web", "index.mjs"), "export default {};", "utf-8");
    writeFileSync(join(src, "messages", "de.json"), contents);
    const failure = packageIntegration({
      rootDir: tmp,
      source: src,
      outFile: join(tmp, "bad-message.tar.gz"),
    });
    await expect(failure).rejects.toThrow(/messages\/de\.json/);
    await expect(failure).rejects.toThrow(reason);
  });

  it.each(EXTRA_WEB_FILES.filter((file) => file.path !== "dist/web/index.mjs.map"))(
    "refuses to package $label beside the web entry",
    async ({ path, named }) => {
      const src = webSource("package-extra-web");
      writeFileSync(join(src, "dist", "web", "index.mjs"), "export default {};", "utf-8");
      mkdirSync(join(src, path, ".."), { recursive: true });
      writeFileSync(join(src, path), "export {};", "utf-8");
      await expect(
        packageIntegration({ rootDir: tmp, source: src, outFile: join(tmp, "extra-web.tar.gz") }),
      ).rejects.toThrow(extraWebFileRefusal(named));
    },
  );

  it("ignores dist/web/index.mjs.map in a source tree and never ships it", async () => {
    const src = webSource("package-web-sourcemap");
    writeFileSync(join(src, "dist", "web", "index.mjs"), "export default {};", "utf-8");
    writeFileSync(
      join(src, "dist", "web", "index.mjs.map"),
      '{"version":3,"mappings":""}',
      "utf-8",
    );
    const result = await packageIntegration({
      rootDir: tmp,
      source: src,
      outFile: join(tmp, "web-sourcemap.tar.gz"),
    });
    expect(result.files).toContain("dist/web/index.mjs");
    expect(result.files).not.toContain("dist/web/index.mjs.map");
  });

  it("leaves a dot-file in messages behind and packages the message files", async () => {
    const src = webSource("package-dotfile");
    writeFileSync(join(src, "dist", "web", "index.mjs"), "export default {};", "utf-8");
    writeFileSync(join(src, "messages", "en.json"), '{ "legend": "Legend" }', "utf-8");
    writeFileSync(join(src, "messages", ".DS_Store"), "\u0000\u0001");
    const result = await packageIntegration({
      rootDir: tmp,
      source: src,
      outFile: join(tmp, "package-dotfile.tar.gz"),
    });
    expect(result.files).toContain("messages/en.json");
    expect(result.files).not.toContain("messages/.DS_Store");
  });

  it("still refuses to package any other stray file in messages", async () => {
    const src = webSource("package-stray-message");
    writeFileSync(join(src, "dist", "web", "index.mjs"), "export default {};", "utf-8");
    writeFileSync(join(src, "messages", "README.md"), "# Messages", "utf-8");
    await expect(
      packageIntegration({ rootDir: tmp, source: src, outFile: join(tmp, "stray.tar.gz") }),
    ).rejects.toThrow(
      /messages\/README\.md is not named messages\/<locale>\.json with a lower-case locale/,
    );
  });

  it("preserves a static preview without creating a frontend bundle", async () => {
    const src = join(tmp, "package-preview-src");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        id: "package-preview",
        frontend: {
          layerSelector: { group: "map-details", labelKey: "example", preview: "preview.svg" },
        },
      }),
      "utf-8",
    );
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="2"/></svg>';
    writeFileSync(join(src, "preview.svg"), svg);

    const artifact = join(tmp, "package-preview.tar.gz");
    const result = await packageIntegration({
      rootDir: tmp,
      source: src,
      outFile: artifact,
    });
    expect(result.files).not.toContain("dist/frontend/index.js");
    expect(existsSync(join(src, "dist", "frontend", "index.js"))).toBe(false);

    await installIntegration({ rootDir: tmp, source: artifact, sourceKind: "artifact" });
    const installed = join(tmp, "custom_integrations", "package-preview");
    expect(readFileSync(join(installed, "preview.svg"), "utf-8")).toBe(svg);
    expect(existsSync(join(installed, "dist", "frontend", "index.js"))).toBe(false);
  });
});

describe("installIntegration (what the operations agent loads)", () => {
  const schemaManifest = (id: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      ...baseManifest,
      id,
      configSchema: { type: "object", properties: { region: { enum: ["eu", "us"] } } },
      ...extra,
    });
  const install = (source: string, sourceKind: "artifact" | "source" = "artifact") =>
    installIntegration({ source, sourceKind, rootDir: tmp });
  /**
   * The installed integrations the agent's per-integration check accepts. The
   * agent itself loads only what it installed and recorded; this is what a
   * direct install leaves for it to verify.
   */
  const agentLoads = () =>
    readdirSync(join(tmp, "custom_integrations"))
      .filter((name) => !name.startsWith("."))
      .filter((name) => {
        try {
          services.assertTrustedIntegrationDirectory(join(tmp, "custom_integrations", name), name);
          return true;
        } catch {
          return false;
        }
      })
      .sort();
  const mode = (path: string) => lstatSync(path).mode & 0o777;

  /** A Debian or Ubuntu login shell's umask while `run` runs. */
  async function underUmask002<T>(run: () => Promise<T>): Promise<T> {
    const previous = process.umask(0o002);
    try {
      return await run();
    } finally {
      process.umask(previous);
    }
  }

  async function installKept(): Promise<void> {
    const artifact = join(tmp, "kept.tar.gz");
    writeTarFixture(artifact, [{ name: "manifest.json", data: schemaManifest("kept") }]);
    await install(artifact);
  }

  it("installs an archive declaring 0666 and 0664 modes with the modes the agent loads", async () => {
    const artifact = join(tmp, "loose-modes.tar.gz");
    writeTarFixture(artifact, [
      { name: "assets/", type: "5", mode: 0o777 },
      { name: "manifest.json", data: schemaManifest("loose-modes"), mode: 0o666 },
      { name: "strings/en.json", data: "{}", mode: 0o664 },
      { name: "assets/data.json", data: "{}", mode: 0o000 },
    ]);
    await underUmask002(() => install(artifact));

    const installed = join(tmp, "custom_integrations", "loose-modes");
    expect(mode(join(tmp, "custom_integrations"))).toBe(0o755);
    expect(mode(installed)).toBe(0o755);
    expect(mode(join(installed, "manifest.json"))).toBe(0o644);
    expect(mode(join(installed, "strings"))).toBe(0o755);
    expect(mode(join(installed, "strings", "en.json"))).toBe(0o644);
    expect(mode(join(installed, "assets"))).toBe(0o755);
    expect(mode(join(installed, "assets", "data.json"))).toBe(0o644);
    expect(agentLoads()).toEqual(["loose-modes"]);
  });

  it("installs a local source written under umask 002 with the modes the agent loads", async () => {
    const source = join(tmp, "local-loose");
    mkdirSync(join(source, "strings"), { recursive: true });
    writeFileSync(join(source, "manifest.json"), schemaManifest("local-loose"));
    writeFileSync(join(source, "strings", "en.json"), "{}");
    chmodSync(join(source, "manifest.json"), 0o664);
    chmodSync(join(source, "strings"), 0o775);
    await underUmask002(() => install(source, "source"));

    const installed = join(tmp, "custom_integrations", "local-loose");
    expect(mode(installed)).toBe(0o755);
    expect(mode(join(installed, "manifest.json"))).toBe(0o644);
    expect(mode(join(installed, "strings"))).toBe(0o755);
    expect(agentLoads()).toEqual(["local-loose"]);
  });

  it("refuses a hard-linked manifest.json and keeps the installed integrations loadable", async () => {
    await installKept();
    const linkedTo = join(tmp, "manifest-linked-to.tar.gz");
    writeTarFixture(linkedTo, [
      { name: "copy.json", data: schemaManifest("linked-to") },
      { name: "manifest.json", type: "1", linkName: "copy.json" },
    ]);
    await expectArtifactRejection(linkedTo, "linked-to", /Unsupported artifact entry type '1'/);
    const linkedFrom = join(tmp, "manifest-linked-from.tar.gz");
    writeTarFixture(linkedFrom, [
      { name: "manifest.json", data: schemaManifest("linked-from") },
      { name: "alias.json", type: "1", linkName: "manifest.json" },
    ]);
    await expectArtifactRejection(linkedFrom, "linked-from", /Unsupported artifact entry type '1'/);
    expect(agentLoads()).toEqual(["kept"]);
  });

  it("refuses a symlinked manifest.json from an archive or a local source", async () => {
    await installKept();
    const artifact = join(tmp, "manifest-symlink.tar.gz");
    writeTarFixture(artifact, [
      { name: "real.json", data: schemaManifest("manifest-symlink") },
      { name: "manifest.json", type: "2", linkName: "real.json" },
    ]);
    await expectArtifactRejection(
      artifact,
      "manifest-symlink",
      /Unsupported artifact entry type '2'/,
    );

    const source = join(tmp, "local-symlink");
    mkdirSync(source);
    writeFileSync(join(source, "real.json"), schemaManifest("local-symlink"));
    symlinkSync("real.json", join(source, "manifest.json"));
    await expect(install(source, "source")).rejects.toThrow(/not a symbolic link/);
    expect(existsSync(join(tmp, "custom_integrations", "local-symlink"))).toBe(false);
    expect(agentLoads()).toEqual(["kept"]);
  });

  it("installs a local source's hard-linked manifest.json as a file of its own", async () => {
    // A local source is copied file by file, so no link survives the copy.
    const source = join(tmp, "local-hardlink");
    mkdirSync(source);
    writeFileSync(join(source, "manifest.json"), schemaManifest("local-hardlink"));
    linkSync(join(source, "manifest.json"), join(source, "alias.json"));
    await install(source, "source");
    const installed = join(tmp, "custom_integrations", "local-hardlink", "manifest.json");
    expect(lstatSync(installed).nlink).toBe(1);
    expect(agentLoads()).toEqual(["local-hardlink"]);
  });

  /** A manifest whose description holds a byte that is not UTF-8. */
  function invalidUtf8Manifest(id: string): Buffer {
    const [head, tail] = schemaManifest(id, { description: "X" }).split('"X"');
    return Buffer.concat([Buffer.from(`${head}"`), Buffer.from([0xff]), Buffer.from(`"${tail}`)]);
  }

  it("refuses manifests the agent's loader would reject", async () => {
    await installKept();
    const cases: Array<[string, Buffer | string, RegExp]> = [
      [
        "oversized",
        `${schemaManifest("oversized")}${" ".repeat(services.MAX_INTEGRATION_MANIFEST_BYTES)}`,
        /exceeds the 128 KiB limit/,
      ],
      [
        "unaccepted-schema",
        schemaManifest("unaccepted-schema", {
          configSchema: {
            type: "object",
            properties: { region: { type: "string", examples: ["eu"] } },
          },
        }),
        /configSchema uses a construct/,
      ],
      ["invalid-utf8", invalidUtf8Manifest("invalid-utf8"), /not valid UTF-8/],
      [`a${"b".repeat(48)}`, schemaManifest(`a${"b".repeat(48)}`), /at most 48 characters/],
    ];
    for (const [id, data, message] of cases) {
      const artifact = join(tmp, "refused.tar.gz");
      writeTarFixture(artifact, [{ name: "manifest.json", data }]);
      await expectArtifactRejection(artifact, id, message);
    }
    expect(agentLoads()).toEqual(["kept"]);
  });

  it("restores a rollback backup with the modes the agent loads", async () => {
    await installKept();
    const target = join(tmp, "custom_integrations", "kept");
    const backup = backupInstalledIntegration(tmp, "kept") as NonNullable<
      ReturnType<typeof backupInstalledIntegration>
    >;
    chmodSync(join(backup.backupDirectory, "manifest.json"), 0o666);
    chmodSync(backup.backupDirectory, 0o777);
    // Historical backups do not grant ownership of the current publication.
    expect(() => restoreInstalledIntegration(tmp, backup)).toThrow(/ownership receipt/);
    expect(agentLoads()).toEqual(["kept"]);
    removeIntegration({ rootDir: tmp, id: "kept" });
    restoreInstalledIntegration(tmp, backup);
    expect(mode(target)).toBe(0o755);
    expect(mode(join(target, "manifest.json"))).toBe(0o644);
    expect(agentLoads()).toEqual(["kept"]);
  });
});

describe("packageIntegration (what the operations agent loads)", () => {
  it("refuses a manifest larger than the agent reads", async () => {
    const source = join(tmp, "oversized-source");
    mkdirSync(source);
    writeFileSync(
      join(source, "manifest.json"),
      `${JSON.stringify({ ...baseManifest, id: "oversized-source" })}${" ".repeat(services.MAX_INTEGRATION_MANIFEST_BYTES)}`,
    );
    await expect(
      packageIntegration({ rootDir: tmp, source, outFile: join(tmp, "out.tar.gz") }),
    ).rejects.toThrow(/manifest\.json exceeds its 131072-byte limit/);
  });
});

describe("integration rollback backups", () => {
  it("preserves a current target without a transaction receipt and restores the backup only after explicit removal", () => {
    writeIntegration("custom_integrations", "weather-radar", {
      ...baseManifest,
      id: "weather-radar",
    });
    const target = join(tmp, "custom_integrations", "weather-radar");
    writeFileSync(join(target, "version.txt"), "old", "utf8");
    const backup = backupInstalledIntegration(tmp, "weather-radar");
    expect(backup).not.toBeNull();

    writeFileSync(join(target, "version.txt"), "new", "utf8");
    writeFileSync(join(target, "new-only.txt"), "new", "utf8");
    expect(() => restoreInstalledIntegration(tmp, backup as NonNullable<typeof backup>)).toThrow(
      /ownership receipt/,
    );
    expect(readFileSync(join(target, "version.txt"), "utf8")).toBe("new");
    removeIntegration({ rootDir: tmp, id: "weather-radar" });
    restoreInstalledIntegration(tmp, backup as NonNullable<typeof backup>);

    expect(readFileSync(join(target, "version.txt"), "utf8")).toBe("old");
    expect(existsSync(join(target, "new-only.txt"))).toBe(false);
    expect(existsSync((backup as NonNullable<typeof backup>).backupDirectory)).toBe(false);
  });
});

describe("removeIntegration", () => {
  it("removes the directory", () => {
    writeIntegration("custom_integrations", "weather-radar", {
      ...baseManifest,
      id: "weather-radar",
    });
    removeIntegration({ id: "weather-radar", rootDir: tmp });
    expect(existsSync(join(tmp, "custom_integrations", "weather-radar"))).toBe(false);
  });

  it("throws when the integration is not installed", () => {
    expect(() => removeIntegration({ id: "ghost", rootDir: tmp })).toThrow(/not installed/);
  });

  it("rejects a path-traversal id (defense in depth)", () => {
    expect(() => removeIntegration({ id: "../../etc/cron.d/evil", rootDir: tmp })).toThrow(
      /Invalid integration id/,
    );
  });

  it("rejects an empty id", () => {
    expect(() => removeIntegration({ id: "", rootDir: tmp })).toThrow(/Invalid integration id/);
  });
});

describe("installIntegration security", () => {
  it("rejects a local integration that uses a built-in integration id", async () => {
    writeIntegration("integrations", "core-feature", {
      ...baseManifest,
      id: "core-feature",
      name: "Trusted built-in",
      quality: "built-in",
    });
    const builtInManifestPath = join(tmp, "integrations", "core-feature", "manifest.json");
    const builtInManifest = readFileSync(builtInManifestPath, "utf-8");
    const source = join(tmp, "community-source");
    mkdirSync(source, { recursive: true });
    writeFileSync(
      join(source, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "core-feature", name: "Untrusted community" }),
      "utf-8",
    );

    await expect(installIntegration({ source, rootDir: tmp })).rejects.toThrow(
      /built-in integration id/i,
    );

    expect(existsSync(join(tmp, "custom_integrations", "core-feature"))).toBe(false);
    expect(readFileSync(builtInManifestPath, "utf-8")).toBe(builtInManifest);
  });

  it("rejects an integration artifact that uses a built-in integration id before replacement", async () => {
    writeIntegration("integrations", "core-feature", {
      ...baseManifest,
      id: "core-feature",
      name: "Trusted built-in",
      quality: "built-in",
    });
    const source = join(tmp, "community-artifact-source");
    mkdirSync(source, { recursive: true });
    writeFileSync(
      join(source, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "core-feature", name: "Untrusted artifact" }),
      "utf-8",
    );
    const artifact = join(tmp, "community-artifact.tar.gz");
    writeTarGz(source, artifact);
    const installed = join(tmp, "custom_integrations", "core-feature");
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, "keep.txt"), "existing install", "utf-8");

    await expect(
      installIntegration({ source: artifact, sourceKind: "artifact", rootDir: tmp }),
    ).rejects.toThrow(/built-in integration id/i);

    expect(readFileSync(join(installed, "keep.txt"), "utf-8")).toBe("existing install");
  });

  it("rejects a remote artifact without a SHA-256 pin before downloading", async () => {
    await expect(
      installIntegration({
        source: "https://example.com/community.tar.gz",
        sourceKind: "artifact",
        rootDir: tmp,
      }),
    ).rejects.toThrow(/require an expected SHA-256 digest/);
  });

  it("rejects a preview symlink that escapes the integration", async () => {
    const outside = join(tmp, "outside.svg");
    writeFileSync(outside, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const src = join(tmp, "escaping-preview-link");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({
        ...baseManifest,
        id: "escaping-preview-link",
        frontend: {
          layerSelector: { group: "map-details", labelKey: "example", preview: "preview.svg" },
        },
      }),
    );
    symlinkSync(outside, join(src, "preview.svg"));

    await expect(installIntegration({ source: src, rootDir: tmp })).rejects.toThrow(
      /frontend\.layerSelector\.preview.*symlink/,
    );
  });

  it("rejects a manifest with a path-traversal id", async () => {
    const src = join(tmp, "evil");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "../../etc/cron.d/evil" }),
      "utf-8",
    );
    // Schema regex catches this at validation time, before any path concatenation.
    await expect(installIntegration({ source: src, rootDir: tmp })).rejects.toThrow(
      /Manifest validation failed/,
    );
    expect(existsSync(join(tmp, "custom_integrations", "..", "..", "etc"))).toBe(false);
  });

  it("rejects a manifest with id containing JS-injection characters", async () => {
    const src = join(tmp, "injection");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: 'x"; window.evil()//' }),
      "utf-8",
    );
    await expect(installIntegration({ source: src, rootDir: tmp })).rejects.toThrow(
      /Manifest validation failed/,
    );
  });

  it("rejects a non-https Git URL", async () => {
    await expect(
      installIntegration({ source: "http://github.com/owner/repo.git", rootDir: tmp }),
    ).rejects.toThrow(/Only https/);
  });

  it("rejects a Git URL on an off-allowlist host", async () => {
    await expect(
      installIntegration({ source: "https://random.example.com/repo.git", rootDir: tmp }),
    ).rejects.toThrow(/not in the repository allowlist/);
  });

  it("rejects a local source when allowLocalSources is false", async () => {
    const src = join(tmp, "src-int");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "manifest.json"),
      JSON.stringify({ ...baseManifest, id: "ads-b" }),
      "utf-8",
    );
    await expect(
      installIntegration({ source: src, rootDir: tmp, allowLocalSources: false }),
    ).rejects.toThrow(/Local paths are not allowed/);
    expect(existsSync(join(tmp, "custom_integrations", "ads-b"))).toBe(false);
  });
});
