import { createRequire } from "node:module";
import { defineConfig } from "tsup";
import { WEB_BUNDLED_LIBRARIES } from "../../scripts/bundled-library-policy.mjs";
import { bundledNoticesPlugin } from "../extension-contracts/bundled-notices.mjs";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    shared: "src/shared.ts",
    testing: "src/testing.ts",
  },
  format: ["esm"],
  clean: true,
  dts: { resolve: ["geojson"] },
  esbuildOptions(options) {
    options.metafile = true;
  },
  esbuildPlugins: [
    bundledNoticesPlugin(WEB_BUNDLED_LIBRARIES, {
      declarationInputs: [createRequire(import.meta.url).resolve("@types/geojson/index.d.ts")],
    }),
  ],
});
