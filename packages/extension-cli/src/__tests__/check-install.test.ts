import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { packageIntegration } from "@openmapx/integration-framework/installer";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkInstallArchive } from "../commands/check-install";
import { validateAuthoringInput } from "../commands/validate";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "check-install-test-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function archive(code: string, web = false) {
  const source = join(root, "source");
  mkdirSync(join(source, "dist/backend"), { recursive: true });
  writeFileSync(
    join(source, "manifest.json"),
    JSON.stringify({
      id: "install-check-demo",
      version: "1.0.0",
      platform: "1.0",
      ...(web
        ? { webPlatform: "1.0", frontend: { entry: "dist/web/index.mjs", mapLayer: true } }
        : {}),
      author: "Example",
      license: "MIT",
      domains: ["weather"],
      backend: { entry: "dist/backend/index.mjs" },
    }),
  );
  writeFileSync(join(source, "dist/backend/index.mjs"), code);
  if (web) {
    mkdirSync(join(source, "dist/web"));
    writeFileSync(join(source, "dist/web/index.mjs"), "export default {};");
  }
  const path = join(root, "demo.tar.gz");
  await packageIntegration({ rootDir: root, source, outFile: path });
  return path;
}

describe("archive install check", () => {
  it("uses host admission and import checks without executing the bundle or changing the archive", async () => {
    const path = await archive(
      'import { ProviderDeclinedError } from "@openmapx/integration-sdk/errors"; throw new Error("must not execute"); export function setup() {}',
    );
    const original = readFileSync(path);
    const lines: string[] = [];
    const before = readdirSync(root);
    await expect(checkInstallArchive(path, (line) => lines.push(line), root)).resolves.toEqual({
      id: "install-check-demo",
    });
    expect(lines).toEqual([
      "✓ Archive installation",
      "✓ Installed directory validation",
      "✓ Backend bundle imports",
    ]);
    expect(readFileSync(path)).toEqual(original);
    expect(readdirSync(root)).toEqual(before);
  });

  it("refuses an archived backend that imports host internals and removes its temporary root", async () => {
    const path = await archive('import "@openmapx/core"; export function setup() {}');
    const lines: string[] = [];
    const before = readdirSync(root);
    await expect(checkInstallArchive(path, (line) => lines.push(line), root)).rejects.toThrow(
      /Backend bundle imports:.*@openmapx\/core/,
    );
    expect(lines).toEqual(["✓ Archive installation", "✓ Installed directory validation"]);
    expect(readdirSync(root)).toEqual(before);
    expect(existsSync(path)).toBe(true);
  });

  it("refuses a corrupt archive at the installation step", async () => {
    const path = join(root, "bad.tar.gz");
    writeFileSync(path, "not an archive");
    await expect(checkInstallArchive(path, () => {})).rejects.toThrow(/Archive installation:/);
  });

  it("refuses an installed schema that changes after archive admission and cleans up", async () => {
    const path = await archive("export function setup() {}");
    const original = readFileSync(path);
    const lines: string[] = [];
    const before = readdirSync(root);
    await expect(
      checkInstallArchive(
        path,
        (line) => {
          lines.push(line);
          if (line !== "✓ Archive installation") return;
          const store = readdirSync(root).find((name) =>
            name.startsWith("openmapx-ext-check-install-"),
          );
          if (!store) throw new Error("temporary installation missing");
          const manifestPath = join(
            root,
            store,
            "custom_integrations/install-check-demo/manifest.json",
          );
          const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
          manifest.configSchema = {
            type: "object",
            properties: {
              feedUrl: { type: "string", pattern: "^https://www\\.ndbc\\.noaa\\.gov/" },
            },
          };
          writeFileSync(manifestPath, JSON.stringify(manifest));
        },
        root,
      ),
    ).rejects.toThrow(/Installed directory validation:.*feedUrl\.pattern/);
    expect(lines).toEqual(["✓ Archive installation"]);
    expect(readdirSync(root)).toEqual(before);
    expect(readFileSync(path)).toEqual(original);
  });
});

it("rejects newer web protocols in source and archived overlays", async () => {
  const path = await archive("export function setup() {}", true);
  const source = join(root, "source");
  const file = join(source, "manifest.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...manifest, webPlatform: "1.1" }));
  expect.soft((await validateAuthoringInput(source)).errors.join()).toMatch(/web.*protocol/i);
  await expect
    .soft(packageIntegration({ rootDir: root, source, outFile: `${path}.new` }))
    .rejects.toThrow(/web.*protocol/i);
  const tar = gunzipSync(readFileSync(path));
  const offset = tar.indexOf("1.0", tar.indexOf('"webPlatform"'));
  expect(offset).toBeGreaterThan(0);
  tar.write("1.1", offset);
  writeFileSync(path, gzipSync(tar));
  await expect(checkInstallArchive(path, () => {}, root)).rejects.toThrow(/web.*protocol/i);
});
