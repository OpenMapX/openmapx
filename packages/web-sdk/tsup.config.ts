import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    shared: "src/shared.ts",
    testing: "src/testing.ts",
  },
  format: ["esm"],
  clean: true,
  // The declarations are rolled up so they name no private workspace package:
  // those are not on npm, and an author's type checker could not resolve them.
  dts: {
    resolve: ["@openmapx/core", "@openmapx/mobility-core", "@openmapx/integration-framework"],
  },
});
