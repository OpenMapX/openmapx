import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { defineConfig } from "tsup";
import {
  WEB_BUNDLED_DECLARATIONS,
  WEB_BUNDLED_LIBRARIES,
} from "../../scripts/bundled-library-policy.mjs";
import { bundledNoticesPlugin } from "../extension-contracts/bundled-notices.mjs";

assert.deepEqual(
  new Set(WEB_BUNDLED_DECLARATIONS.map(({ name }) => name)),
  new Set(WEB_BUNDLED_LIBRARIES.keys()),
  "Web declaration inputs must match the bundle allowlist",
);
const require = createRequire(import.meta.url);

export default defineConfig({
  entry: {
    index: "src/index.ts",
    shared: "src/shared.ts",
    testing: "src/testing.ts",
  },
  format: ["esm"],
  clean: true,
  dts: { resolve: WEB_BUNDLED_DECLARATIONS.map(({ module }) => module) },
  esbuildOptions(options) {
    options.metafile = true;
  },
  esbuildPlugins: [
    bundledNoticesPlugin(WEB_BUNDLED_LIBRARIES, {
      declarationInputs: WEB_BUNDLED_DECLARATIONS.map(({ entry }) => require.resolve(entry)),
    }),
  ],
});
