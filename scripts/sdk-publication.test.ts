import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
it.each(["integration-sdk", "web-sdk"])("prepares %s for independent consumers", (slug) => {
  const manifest = JSON.parse(readFileSync(resolve(root, `packages/${slug}/package.json`), "utf8"));
  expect(manifest.private).toBeUndefined();
  expect(manifest.version).toBe("1.0.0");
  expect(manifest.files).toEqual(["dist", "api-report.json", "LICENSE"]);
  expect(manifest.exports["./api-report.json"]).toBe("./api-report.json");
  expect(manifest.publishConfig.exports["./api-report.json"]).toBe("./api-report.json");
  expect(manifest.publishConfig.exports["./package.json"]).toBe("./package.json");
  for (const [subpath, target] of Object.entries(manifest.publishConfig.exports)) {
    if (subpath.endsWith(".json")) continue;
    const name = subpath === "." ? "index" : subpath.slice(2);
    expect(target).toEqual({ types: `./dist/${name}.d.ts`, import: `./dist/${name}.js` });
  }
  expect(manifest.scripts.prepack).toBe("pnpm build && node ../../scripts/pack-manifest.mjs apply");
  expect(manifest.scripts.postpack).toBe("node ../../scripts/pack-manifest.mjs restore");
});
