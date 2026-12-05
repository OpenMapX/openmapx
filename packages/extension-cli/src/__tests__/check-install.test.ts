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
import { packageIntegration } from "@openmapx/integration-framework/installer";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkInstallArchive } from "../commands/check-install";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "check-install-test-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function archive(code: string) {
  const source = join(root, "source");
  mkdirSync(join(source, "dist/backend"), { recursive: true });
  writeFileSync(
    join(source, "manifest.json"),
    JSON.stringify({
      id: "install-check-demo",
      version: "1.0.0",
      platform: "1.0",
      author: "Example",
      license: "MIT",
      domains: ["weather"],
      backend: { entry: "dist/backend/index.mjs" },
    }),
  );
  writeFileSync(join(source, "dist/backend/index.mjs"), code);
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
});
