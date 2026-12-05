import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterEach, expect, it } from "vitest";
import {
  bundledNoticesPlugin,
  noticesForInputs,
} from "../packages/extension-contracts/bundled-notices.mjs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function library(licenseText = "Copyright Example\nPermission to copy.") {
  const root = mkdtempSync(join(tmpdir(), "sdk-notices-"));
  roots.push(root);
  mkdirSync(join(root, "lib"));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "example",
      version: "2.0.0",
      license: "CC-BY-3.0",
      author: "Example Authors",
      homepage: "https://example.org/source",
    }),
  );
  writeFileSync(join(root, "LICENSE"), licenseText);
  writeFileSync(join(root, "NOTICE"), "Data attribution: Example Authors");
  writeFileSync(join(root, "lib/index.js"), "export const value = 1;");
  return join(root, "lib/index.js");
}
it("derives and deduplicates full notices and attribution from actual bundle inputs", () => {
  const input = library();
  expect(noticesForInputs([input, input], new Set(["example"]))).toEqual([
    {
      name: "example",
      version: "2.0.0",
      license: "CC-BY-3.0",
      author: "Example Authors",
      projectUrl: "https://example.org/source",
      licenseText: "Copyright Example\nPermission to copy.",
      attribution: "Data attribution: Example Authors",
    },
  ]);
});
it("names an unreviewed bundled library in the build failure", () => {
  expect(() => noticesForInputs([library()], new Set())).toThrow(/example.*not.*allowlist/);
});
it("refuses a bundled library without licence text", () => {
  expect(() => noticesForInputs([library("")], new Set(["example"]))).toThrow(
    /example.*licence text/,
  );
});
it("carries an upstream Creative Commons dedication and attribution with its full legal code", () => {
  const input = library("");
  writeFileSync(
    join(input, "../../README.md"),
    "Copyright Example. Creative Commons Attribution License 3.0 Unported.",
  );
  const [notice] = noticesForInputs([input], new Set(["example"]));
  expect(notice.licenseText).toContain("THE WORK (AS DEFINED BELOW) IS PROVIDED UNDER THE TERMS");
  expect(notice.attribution).toContain("Copyright Example");
});

it("writes notices from the libraries with bytes in the actual bundle", async () => {
  const input = library();
  const output = join(input, "../../dist/THIRD-PARTY-NOTICES.json");
  await build({
    entryPoints: [input],
    outdir: join(input, "../../dist"),
    bundle: true,
    metafile: true,
    plugins: [bundledNoticesPlugin(new Set(["example"]), { outputPath: output })],
  });
  expect(JSON.parse(readFileSync(output, "utf8")).notices).toEqual([
    expect.objectContaining({
      name: "example",
      version: "2.0.0",
      licenseText: "Copyright Example\nPermission to copy.",
    }),
  ]);
});

it("creates the notices directory when a clean build has not written it yet", async () => {
  const input = library();
  const output = join(input, "../../dist/THIRD-PARTY-NOTICES.json");
  await build({
    entryPoints: [input],
    outdir: join(input, "../../dist"),
    bundle: true,
    metafile: true,
    write: false,
    plugins: [bundledNoticesPlugin(new Set(["example"]), { outputPath: output })],
  });
  expect(JSON.parse(readFileSync(output, "utf8")).bundledLibraries).toEqual([
    { name: "example", version: "2.0.0" },
  ]);
});
