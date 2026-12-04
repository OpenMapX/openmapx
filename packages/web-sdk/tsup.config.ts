import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    shared: "src/shared.ts",
    testing: "src/testing.ts",
  },
  format: ["esm"],
  clean: true,
  dts: { resolve: ["geojson"] },
});
