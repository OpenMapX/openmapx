import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { INTEGRATION_ARCHIVE_LIMITS, WEB_ENTRY_PATH } from "@openmapx/extension-contracts/archive";
import { build } from "esbuild";
import {
  type BundleReport,
  packageNameFromNodeModulesPath,
  undeclaredBundledPackages,
} from "./backend.js";
import {
  classifySpecifier,
  rewriteSharedImports,
  SHARED_PRELUDE,
  sharedModulesPlugin,
} from "./shared-modules.js";

const PRIVATE_SHARED_INPUT =
  /node_modules\/(react|react-dom|scheduler|maplibre-gl|@emotion\/(react|styled|cache)|@mui\/(material|system|private-theming|styled-engine)|@tanstack\/(react-query|query-core)|@openmapx\/web-sdk)\//;

export async function buildWeb(options: {
  source: string;
  entry: string;
  integrationId: string;
  minify: boolean;
  sourcemap: boolean;
}): Promise<BundleReport> {
  const source = realpathSync(resolve(options.source));
  const outPath = join(source, WEB_ENTRY_PATH);
  const mapPath = `${outPath}.map`;
  rmSync(outPath, { force: true });
  rmSync(mapPath, { force: true });
  const result = await build({
    absWorkingDir: source,
    entryPoints: [options.entry],
    outdir: "dist/web",
    entryNames: "index",
    outExtension: { ".js": ".mjs" },
    write: false,
    bundle: true,
    preserveSymlinks: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    splitting: false,
    jsx: "automatic",
    jsxImportSource: "react",
    jsxDev: false,
    tsconfigRaw: {
      ...(existsSync(join(source, "tsconfig.json"))
        ? { extends: join(source, "tsconfig.json") }
        : {}),
      compilerOptions: { jsx: "react-jsx", jsxImportSource: "react" },
    },
    define: { "process.env.NODE_ENV": '"production"' },
    minify: options.minify,
    legalComments: "none",
    sourcemap: options.sourcemap ? "external" : false,
    metafile: true,
    logLevel: "silent",
    mainFields: ["browser", "module", "main"],
    loader: {
      ".css": "css",
      ".module.css": "local-css",
      ".svg": "dataurl",
      ".png": "dataurl",
      ".jpg": "dataurl",
      ".webp": "dataurl",
      ".woff2": "dataurl",
    },
    plugins: [sharedModulesPlugin()],
  });

  const output = result.metafile.outputs[WEB_ENTRY_PATH];
  const javascript = result.outputFiles.find((file) => file.path === outPath);
  if (!output || !javascript) throw new Error(`esbuild did not produce ${WEB_ENTRY_PATH}.`);
  if (!output.exports.includes("default")) {
    throw new Error(
      "src/web/index.tsx must have a default export that maps slot names to components.",
    );
  }
  for (const imp of output.imports) {
    if (classifySpecifier(imp.path).kind !== "shared") {
      throw new Error(`The bundle still imports "${imp.path}".`);
    }
  }
  for (const input of Object.keys(result.metafile.inputs)) {
    const match = input.replaceAll("\\", "/").match(PRIVATE_SHARED_INPUT);
    if (!match) continue;
    const importer =
      Object.entries(result.metafile.inputs).find(([, metadata]) =>
        metadata.imports.some((imp) => imp.path === input),
      )?.[0] ?? options.entry;
    throw new Error(
      `The bundle contains its own copy of ${match[1]}. It must come from OpenMapX; remove the direct import of ${importer}.`,
    );
  }
  const [undeclared] = undeclaredBundledPackages({ source, metafile: result.metafile });
  if (undeclared) {
    const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8")) as {
      devDependencies?: Record<string, string>;
    };
    if (Object.hasOwn(pkg.devDependencies ?? {}, undeclared)) {
      throw new Error(
        `${undeclared} is bundled but listed in devDependencies. Move it to dependencies so its licence is recorded in dist/licenses.json.`,
      );
    }
    throw new Error(
      `${undeclared} is bundled but not listed in dependencies. Add it to dependencies so its licence is recorded in dist/licenses.json.`,
    );
  }
  const css = result.outputFiles.find((file) => file.path.endsWith(".css"));
  const id = JSON.stringify(`openmapx-integration-${options.integrationId}`);
  const cssStatement = css
    ? `(()=>{if(typeof document==="undefined")return;const o=document.getElementById(${id}),s=document.createElement("style");s.id=${id};s.textContent=${JSON.stringify(css.text)};o?o.replaceWith(s):document.head.appendChild(s)})();`
    : "";
  const { head, body } = rewriteSharedImports(javascript.text);
  const bytes = Buffer.from(`${SHARED_PRELUDE}${cssStatement}${head}\n${body}`);
  if (bytes.length > INTEGRATION_ARCHIVE_LIMITS.webEntryBytes) {
    throw new Error(
      `${WEB_ENTRY_PATH} is ${bytes.length} bytes, which exceeds the ${INTEGRATION_ARCHIVE_LIMITS.webEntryBytes}-byte limit.`,
    );
  }
  const warnings =
    bytes.length > 1024 * 1024
      ? [
          `${WEB_ENTRY_PATH} is ${Math.ceil(bytes.length / 1024)} KiB. Every visitor of the map downloads it.`,
        ]
      : [];
  const bundledPackages = [
    ...new Set(
      Object.keys(result.metafile.inputs)
        .map(packageNameFromNodeModulesPath)
        .filter((name) => name !== null),
    ),
  ].sort();
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, bytes);
    const mapOutput = result.outputFiles.find((file) => file.path === mapPath);
    if (mapOutput) {
      const map = JSON.parse(mapOutput.text) as { mappings: string };
      map.mappings = `;${map.mappings}`;
      writeFileSync(mapPath, JSON.stringify(map));
    }
  } catch (error) {
    rmSync(outPath, { force: true });
    rmSync(mapPath, { force: true });
    throw error;
  }
  return {
    outFile: WEB_ENTRY_PATH,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bundledPackages,
    warnings,
  };
}
