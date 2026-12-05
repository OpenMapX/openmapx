import { defineConfig } from "tsup";
export default defineConfig({
  entry: {
    schemas: "src/schemas.ts",
    artifact: "src/artifact.ts",
    archive: "src/archive.ts",
    grants: "src/grants.ts",
    index: "src/index.ts",
    integration: "src/integration.ts",
    service: "src/service.ts",
    extension: "src/extension.ts",
    platform: "src/platform.ts",
    contributors: "src/contributors.ts",
    licensing: "src/licensing.ts",
    "licensing-schema": "src/licensing-schema.ts",
    attribution: "src/attribution.ts",
    identifiers: "src/identifiers.ts",
    semver: "src/semver.ts",
    "media-hosts": "src/media-hosts.ts",
    capabilities: "src/capabilities.ts",
  },
  format: ["esm"],
  // One program emits every entry's declarations in the order the bundler loads
  // them, which varies between runs. Stable ordering makes union members and
  // enum keys independent of that order, so packing the same source yields the
  // same bytes.
  dts: { compilerOptions: { ignoreDeprecations: "6.0", stableTypeOrdering: true } },
  clean: true,
  splitting: true,
});
