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
  // One program emits every entry's declarations in the order the bundler loads
  // them, which varies between runs. Stable ordering makes union members and
  // inferred object keys independent of that order, so packing the same source
  // yields the same bytes.
  dts: {
    resolve: WEB_BUNDLED_DECLARATIONS.map(({ module }) => module),
    compilerOptions: { stableTypeOrdering: true },
  },
  esbuildOptions(options) {
    options.metafile = true;
  },
  esbuildPlugins: [
    bundledNoticesPlugin(WEB_BUNDLED_LIBRARIES, {
      declarationInputs: WEB_BUNDLED_DECLARATIONS.map(({ entry }) => require.resolve(entry)),
    }),
  ],
});
