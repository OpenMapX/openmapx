import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { INTEGRATION_ARCHIVE_LIMITS, WEB_ENTRY_PATH } from "@openmapx/extension-contracts/archive";
import { build, type Loader, type Plugin } from "esbuild";
import ts from "typescript";
import { type BundleReport, packageInfoForInput, undeclaredBundledPackages } from "./backend.js";
import {
  classifySpecifier,
  rewriteSharedImports,
  SHARED_PRELUDE,
  scriptStringLiteral,
  sharedModulesPlugin,
} from "./shared-modules.js";

const PRIVATE_SHARED_PACKAGES = new Set([
  "react",
  "react-dom",
  "scheduler",
  "maplibre-gl",
  "@emotion/react",
  "@emotion/styled",
  "@emotion/cache",
  "@mui/material",
  "@mui/system",
  "@mui/private-theming",
  "@mui/styled-engine",
  "@tanstack/react-query",
  "@tanstack/query-core",
  "@openmapx/web-sdk",
]);

const ASSET_LOADERS: Record<string, Loader> = {
  ".svg": "dataurl",
  ".png": "dataurl",
  ".jpg": "dataurl",
  ".webp": "dataurl",
  ".woff2": "dataurl",
};

function cssModulePrefix(source: string, integrationId: string, filePath: string): string {
  const realFile = existsSync(filePath) ? realpathSync(filePath) : resolve(filePath);
  const pkgInfo = packageInfoForInput(source, relative(source, realFile));
  const logicalPath = (
    pkgInfo?.dir ? `${pkgInfo.name}/${relative(pkgInfo.dir, realFile)}` : relative(source, realFile)
  ).replaceAll("\\", "/");
  const safeId = integrationId.replace(/[^a-zA-Z0-9]/g, "_");
  const hash = createHash("sha256").update(logicalPath).digest("hex").slice(0, 8);
  return `omx_${safeId}_${hash}`;
}

function scopedCssModulesPlugin(source: string, integrationId: string, minify: boolean): Plugin {
  const cssByVirtualId = new Map<string, string>();
  return {
    name: "openmapx-scoped-css-modules",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /\.module\.css$/, namespace: "file" }, (args) => {
        if (!args.importer || args.kind !== "import-statement") return undefined;
        const importer = ts.createSourceFile(
          args.importer,
          readFileSync(args.importer, "utf8"),
          ts.ScriptTarget.Latest,
          true,
        );
        for (const statement of importer.statements) {
          if (
            ts.isImportDeclaration(statement) &&
            ts.isStringLiteral(statement.moduleSpecifier) &&
            statement.moduleSpecifier.text === args.path &&
            statement.importClause?.namedBindings
          ) {
            return {
              errors: [
                {
                  text: 'CSS modules require a default import: import styles from "./styles.module.css"; read classes from styles.',
                },
              ],
            };
          }
        }
        return undefined;
      });
      pluginBuild.onResolve({ filter: /^openmapx-scoped-css:/ }, (args) => ({
        path: args.path,
        namespace: "openmapx-scoped-css",
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "openmapx-scoped-css" }, (args) => ({
        contents: cssByVirtualId.get(args.path) ?? "",
        loader: "css",
      }));
      pluginBuild.onLoad({ filter: /\.module\.css$/, namespace: "file" }, async (args) => {
        const entryPrefix = cssModulePrefix(source, integrationId, args.path);
        const entryDir = dirname(args.path);
        const sub = await build({
          stdin: {
            contents: `import s from "./__omx_css_module_entry__"; export default s;`,
            resolveDir: entryDir,
            loader: "js",
          },
          bundle: true,
          write: false,
          format: "esm",
          platform: "browser",
          target: ["es2022"],
          outdir: "out",
          minifyWhitespace: minify,
          minifySyntax: minify,
          minifyIdentifiers: false,
          legalComments: "none",
          logLevel: "silent",
          loader: ASSET_LOADERS,
          plugins: [
            {
              name: "openmapx-css-module-prefix",
              setup(subBuild) {
                const realPaths = new Map<string, string>();
                subBuild.onResolve({ filter: /^\.\/__omx_css_module_entry__$/ }, () => {
                  const virtualName = `${entryPrefix}.module.css`;
                  realPaths.set(virtualName, args.path);
                  return { path: virtualName, namespace: "omx-local-css" };
                });
                subBuild.onResolve({ filter: /\.module\.css$/ }, (subArgs) => {
                  const target = resolve(subArgs.resolveDir, subArgs.path);
                  const prefix = cssModulePrefix(source, integrationId, target);
                  const virtualName = `${prefix}.module.css`;
                  realPaths.set(virtualName, target);
                  return { path: virtualName, namespace: "omx-local-css" };
                });
                subBuild.onLoad({ filter: /.*/, namespace: "omx-local-css" }, (subArgs) => {
                  const realFile = realPaths.get(subArgs.path) ?? args.path;
                  return {
                    contents: readFileSync(realFile, "utf8"),
                    loader: "local-css",
                    resolveDir: dirname(realFile),
                  };
                });
              },
            },
          ],
        });
        const jsFile = sub.outputFiles.find((file) => file.path.endsWith(".js"));
        const cssFile = sub.outputFiles.find((file) => file.path.endsWith(".css"));
        let contents = jsFile?.text ?? "export default {};";
        if (cssFile) {
          const virtualId = `openmapx-scoped-css:${entryPrefix}`;
          cssByVirtualId.set(virtualId, cssFile.text);
          contents = `import ${JSON.stringify(virtualId)};\n${contents}`;
        }
        return { contents, loader: "js", resolveDir: entryDir };
      });
    },
  };
}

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
  const pluginWarnings: string[] = [];
  const result = await build({
    absWorkingDir: source,
    entryPoints: [options.entry],
    outdir: "dist/web",
    entryNames: "index",
    outExtension: { ".js": ".mjs" },
    write: false,
    bundle: true,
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
      ...ASSET_LOADERS,
    },
    plugins: [
      sharedModulesPlugin({
        source,
        onWarning: (warning) => pluginWarnings.push(warning),
      }),
      scopedCssModulesPlugin(source, options.integrationId, options.minify),
    ],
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
    const pkgInfo = packageInfoForInput(source, input);
    if (!pkgInfo || !PRIVATE_SHARED_PACKAGES.has(pkgInfo.name)) continue;
    const importer =
      Object.entries(result.metafile.inputs).find(([, metadata]) =>
        metadata.imports.some((imp) => imp.path === input),
      )?.[0] ?? options.entry;
    throw new Error(
      `The bundle contains its own copy of ${pkgInfo.name}. It must come from OpenMapX; remove the direct import of ${importer}.`,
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
  const id = scriptStringLiteral(`openmapx-integration-${options.integrationId}`);
  const cssStatement = css
    ? `(()=>{if(typeof document==="undefined")return;const o=document.getElementById(${id}),s=document.createElement("style");s.id=${id};s.textContent=${scriptStringLiteral(css.text)};o?o.replaceWith(s):document.head.appendChild(s)})();`
    : "";
  const { head, body } = rewriteSharedImports(javascript.text);
  const bytes = Buffer.from(`${SHARED_PRELUDE}${cssStatement}${head}\n${body}`);
  if (bytes.length > INTEGRATION_ARCHIVE_LIMITS.webEntryBytes) {
    throw new Error(
      `${WEB_ENTRY_PATH} is ${bytes.length} bytes, which exceeds the ${INTEGRATION_ARCHIVE_LIMITS.webEntryBytes}-byte limit.`,
    );
  }
  const warnings = [...pluginWarnings];
  if (bytes.length > 1024 * 1024) {
    warnings.push(
      `${WEB_ENTRY_PATH} is ${Math.ceil(bytes.length / 1024)} KiB. Every visitor of the map downloads it.`,
    );
  }
  const bundledPackages = [
    ...new Set(
      Object.keys(result.metafile.inputs)
        .map((input) => packageInfoForInput(source, input)?.name ?? null)
        .filter((name): name is string => name !== null),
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
