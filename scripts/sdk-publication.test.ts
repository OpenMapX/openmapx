import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
it.each(["integration-sdk", "web-sdk"])("prepares %s for independent consumers", (slug) => {
  const manifest = JSON.parse(readFileSync(resolve(root, `packages/${slug}/package.json`), "utf8"));
  expect(manifest.private).toBeUndefined();
  const report = JSON.parse(
    readFileSync(resolve(root, `packages/${slug}/api-report.json`), "utf8"),
  );
  expect(manifest.version.split(".")[0]).toBe(report.version.split(".")[0]);
  if (report.frozen) expect(manifest.version.split(".")[1]).toBe(report.version.split(".")[1]);
  expect(manifest.engines).toEqual({ node: ">=24" });
  expect(manifest.repository).toEqual({
    type: "git",
    url: "git+https://github.com/OpenMapX/openmapx.git",
    directory: `packages/${slug}`,
  });
  if (slug === "web-sdk") {
    const host = JSON.parse(readFileSync(resolve(root, "apps/web/package.json"), "utf8"));
    expect(manifest.peerDependencies).toEqual(
      Object.fromEntries(
        [
          "react",
          "react-dom",
          "maplibre-gl",
          "@mui/material",
          "@emotion/react",
          "@emotion/styled",
          "@tanstack/react-query",
        ].map((name) => [name, host.dependencies[name]]),
      ),
    );
  }
  expect(manifest.files).toEqual(["dist", "api-report.json", "LICENSE"]);
  expect(manifest.exports["./api-report.json"]).toBe("./api-report.json");
  expect(manifest.publishConfig.exports["./api-report.json"]).toBe("./api-report.json");
  expect(manifest.publishConfig.exports["./package.json"]).toBe("./package.json");
  for (const [subpath, target] of Object.entries(manifest.publishConfig.exports)) {
    if (subpath.endsWith(".json")) continue;
    const name = subpath === "." ? "index" : subpath.slice(2);
    expect(target).toEqual({ types: `./dist/${name}.d.ts`, import: `./dist/${name}.js` });
  }
  expect(manifest.scripts.prepack).toBe("pnpm build && node ../../scripts/pack-manifest.mjs stage");
  expect(manifest.publishConfig.directory).toBe(".publish");
  expect(manifest.publishConfig.linkDirectory).toBe(false);
  expect(manifest.scripts.postpack).toBe("node ../../scripts/pack-manifest.mjs restore");
});
