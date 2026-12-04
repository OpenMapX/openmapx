import { readdirSync, writeFileSync } from "node:fs";
import { defineConfig } from "tsup";
import { noticesForInputs } from "./bundled-notices.mjs";
import { INLINED_WORKSPACE_PACKAGES } from "./inlined-packages.mjs";

// Private workspace packages are inlined into the published build: they are not
// on npm, so an author's bundler could not resolve them. The declarations are
// bundled by rollup.config.mjs, because tsup's declaration build treats every
// dependency as external and does not follow `exports` subpaths.
const inlined = [INLINED_WORKSPACE_PACKAGES, /^(?!@openmapx\/|zod(?:\/|$)|node:).*/];

const entry = Object.fromEntries(
  readdirSync("src")
    .filter((file) => file.endsWith(".ts"))
    .map((file) => [file.slice(0, -".ts".length), `src/${file}`]),
);

// Only contracts and zod are consumer-installed runtime dependencies. Helper
// libraries stay inside the SDK so authors need no host implementation packages.
const external = [/^zod(?:\/|$)/, /^@openmapx\/extension-contracts(?:\/|$)/];

export default defineConfig({
  entry,
  format: ["esm"],
  clean: true,
  noExternal: inlined,
  external,
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  dts: false,
  esbuildOptions(options) {
    options.metafile = true;
  },
  esbuildPlugins: [
    {
      name: "bundled-library-notices",
      setup(build) {
        build.onEnd((result) => {
          if (!result.metafile) return;
          const inputs = Object.values(result.metafile.outputs).flatMap((output) =>
            Object.entries(output.inputs)
              .filter(([, value]) => value.bytesInOutput > 0)
              .map(([path]) => path),
          );
          const notices = noticesForInputs(inputs);
          writeFileSync(
            "dist/THIRD-PARTY-NOTICES.json",
            `${JSON.stringify({ bundledLibraries: notices.map(({ name, version }) => ({ name, version })), notices }, null, 2)}\n`,
          );
        });
      },
    },
  ],
});
