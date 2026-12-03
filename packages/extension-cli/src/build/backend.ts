import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import {
  BACKEND_ENTRY_PATH,
  INTEGRATION_ARCHIVE_LIMITS,
} from "@openmapx/extension-contracts/archive";
import sdkPackage from "@openmapx/integration-sdk/package.json";
import { type BuildOptions, build, type Message, type Metafile } from "esbuild";

const BACKEND_EXTERNALS = [
  "@openmapx/integration-sdk",
  "@openmapx/integration-sdk/*",
  "zod",
  "zod/*",
];

const BACKEND_BANNER =
  'import { createRequire as __openmapxCreateRequire } from "node:module";\nconst require = __openmapxCreateRequire(import.meta.url);';

const SURFACED_WARNING_IDS = new Set(["unsupported-dynamic-import", "unsupported-require-call"]);

// Match the host's exported SDK entries; arbitrary subpaths cannot load there.
const SDK_SPECIFIERS = new Set(
  Object.keys(sdkPackage.exports)
    .filter((entry) => entry === "." || (entry.startsWith("./") && entry !== "./package.json"))
    .map((entry) =>
      entry === "." ? "@openmapx/integration-sdk" : `@openmapx/integration-sdk/${entry.slice(2)}`,
    ),
);

export interface BundleReport {
  outFile: string;
  bytes: number;
  sha256: string;
  bundledPackages: string[];
  warnings: string[];
}

interface ProjectPackageJson {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export interface ResolvedPackageInfo {
  name: string;
  version?: string;
  dir?: string;
}

function isVirtualInput(inputPath: string): boolean {
  return /^[a-zA-Z0-9_-]{2,}:/.test(inputPath);
}

function barePackageName(specifier: string): string | null {
  if (specifier.startsWith(".") || specifier.startsWith("/")) return null;
  const parts = specifier.split("/");
  if (specifier.startsWith("@")) {
    return parts.length >= 2 && parts[1] ? `${parts[0]}/${parts[1]}` : null;
  }
  return parts[0] || null;
}

function canonicalDir(dir: string): string {
  const resolved = resolve(dir);
  return existsSync(resolved) ? realpathSync(resolved) : resolved;
}

export function packageNameFromNodeModulesPath(filePath: string): string | null {
  const segments = filePath.replaceAll("\\", "/").split("/");
  const lastIndex = segments.lastIndexOf("node_modules");
  if (lastIndex === -1 || lastIndex + 1 >= segments.length) return null;
  const first = segments[lastIndex + 1];
  if (!first || first.startsWith(".")) return null;
  if (first.startsWith("@")) {
    const second = segments[lastIndex + 2];
    return second ? `${first}/${second}` : null;
  }
  return first;
}

/**
 * Resolve the owning third-party package of an esbuild input path by reading the
 * nearest `package.json` with a `name` above its real path, stopping at the
 * extension's own root directory. Falls back to `node_modules` path segments for
 * synthetic metafiles whose files do not exist on disk.
 */
export function packageInfoForInput(source: string, inputPath: string): ResolvedPackageInfo | null {
  if (isVirtualInput(inputPath)) return null;
  const absSource = canonicalDir(source);
  const absFile = resolve(absSource, inputPath);
  if (existsSync(absFile)) {
    let dir = dirname(realpathSync(absFile));
    while (true) {
      if (dir === absSource) break;
      const pkgPath = join(dir, "package.json");
      if (existsSync(pkgPath)) {
        let parsed: { name?: unknown; version?: unknown } | undefined;
        try {
          parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
        } catch {
          // Ignore unreadable intermediate package.json files and keep walking up.
        }
        if (typeof parsed?.name === "string" && parsed.name.length > 0) {
          return {
            name: parsed.name,
            version: typeof parsed.version === "string" ? parsed.version : undefined,
            dir,
          };
        }
        if (
          !absFile.startsWith(`${absSource}${sep}`) &&
          !packageNameFromNodeModulesPath(inputPath)
        ) {
          throw new Error(`Bundled package at ${dir} needs a package.json with a name.`);
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (!absFile.startsWith(`${absSource}${sep}`) && !packageNameFromNodeModulesPath(inputPath)) {
      throw new Error(`Bundled package at ${dirname(absFile)} needs a package.json with a name.`);
    }
  }
  const fromPath = packageNameFromNodeModulesPath(inputPath);
  return fromPath ? { name: fromPath } : null;
}

function isAllowedBackendExternal(specifier: string): boolean {
  if (
    specifier === "@openmapx/integration-sdk" ||
    specifier.startsWith("@openmapx/integration-sdk/")
  ) {
    return SDK_SPECIFIERS.has(specifier);
  }
  if (specifier === "zod" || specifier.startsWith("zod/")) {
    return true;
  }
  return isBuiltin(specifier);
}

function readProjectPackageJson(source: string): ProjectPackageJson | null {
  const pkgPath = join(source, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("package.json must contain a JSON object.");
    }
    return parsed as ProjectPackageJson;
  } catch (error) {
    throw new Error(`Failed to read package.json: ${(error as Error).message}`);
  }
}

function formatWarning(warning: Message): string {
  const loc = warning.location;
  const prefix = loc ? `${loc.file}:${loc.line}:${loc.column}: ` : "";
  return `${prefix}${warning.text} [${warning.id}]`;
}

export function undeclaredBundledPackages(options: {
  source: string;
  metafile: Metafile;
}): string[] {
  const absSource = canonicalDir(options.source);
  const pkg = readProjectPackageJson(absSource);
  if (!pkg) return [];

  const declared = new Set<string>([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);

  const undeclared = new Set<string>();
  for (const [inputPath, input] of Object.entries(options.metafile.inputs)) {
    if (isVirtualInput(inputPath)) continue;
    if (packageInfoForInput(absSource, inputPath) !== null) continue;
    for (const imp of input.imports) {
      if (imp.external || isVirtualInput(imp.path)) continue;
      const pkgInfo = packageInfoForInput(absSource, imp.path);
      if (!pkgInfo) continue;
      const originalPkg = imp.original ? barePackageName(imp.original) : null;
      if (!declared.has(pkgInfo.name) && !(originalPkg && declared.has(originalPkg))) {
        undeclared.add(pkgInfo.name);
      }
    }
  }

  return [...undeclared].sort();
}

export function backendEsbuildOptions(options: {
  absSource: string;
  entry: string;
  sourcemap?: boolean;
  write?: boolean;
}): BuildOptions & { metafile: true } {
  return {
    absWorkingDir: options.absSource,
    entryPoints: [options.entry],
    outfile: BACKEND_ENTRY_PATH,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    define: { __dirname: "import.meta.dirname", __filename: "import.meta.filename" },
    splitting: false,
    minify: false,
    legalComments: "none",
    sourcemap: options.sourcemap ? "external" : false,
    metafile: true,
    write: options.write ?? true,
    logLevel: "silent",
    logOverride: {
      "unsupported-dynamic-import": "warning",
      "unsupported-require-call": "warning",
    },
    mainFields: ["module", "main"],
    external: BACKEND_EXTERNALS,
    banner: {
      js: BACKEND_BANNER,
    },
    plugins: [
      {
        name: "host-shared-requires",
        setup(build) {
          build.onResolve({ filter: /^(zod|@openmapx\/integration-sdk)(\/|$)/ }, (args) => {
            if (args.kind !== "require-call") return { path: args.path, external: true };
            return { path: args.path, namespace: "openmapx-backend-shared" };
          });
          build.onLoad({ filter: /.*/, namespace: "openmapx-backend-shared" }, (args) => ({
            contents: `import * as shared from ${JSON.stringify(args.path)}; module.exports = shared;`,
            loader: "js",
          }));
          build.onResolve({ filter: /\.css$/ }, () => ({
            errors: [
              {
                text: "CSS cannot be shipped in a backend bundle. Import it from the web entry instead.",
              },
            ],
          }));
        },
      },
      {
        name: "refuse-native-addons",
        setup(build) {
          build.onLoad({ filter: /\.node$/ }, (args) => ({
            errors: [
              { text: `Native add-ons cannot be shipped in an integration (${args.path}).` },
            ],
          }));
        },
      },
    ],
  };
}

export async function buildBackend(options: {
  source: string;
  entry: string;
  sourcemap: boolean;
}): Promise<BundleReport> {
  const absSource = canonicalDir(options.source);
  const outPath = join(absSource, BACKEND_ENTRY_PATH);
  const mapPath = `${outPath}.map`;

  rmSync(outPath, { force: true });
  rmSync(mapPath, { force: true });

  const result = await build(
    backendEsbuildOptions({
      absSource,
      entry: options.entry,
      sourcemap: options.sourcemap,
      write: true,
    }),
  );

  if (!options.sourcemap) {
    rmSync(mapPath, { force: true });
  }

  try {
    const output =
      result.metafile.outputs[BACKEND_ENTRY_PATH] ??
      Object.entries(result.metafile.outputs).find(([key]) => !key.endsWith(".map"))?.[1];
    if (!output) {
      throw new Error(`esbuild did not produce ${BACKEND_ENTRY_PATH}.`);
    }

    if (!output.exports.includes("setup")) {
      throw new Error(`${options.entry} must export a function named setup.`);
    }

    for (const imp of output.imports) {
      if (!isAllowedBackendExternal(imp.path)) {
        if (imp.path.startsWith("@openmapx/integration-sdk/")) {
          throw new Error(
            `"${imp.path}" is not an entry point of @openmapx/integration-sdk. Import from one of the SDK's public entry points.`,
          );
        }
        if (imp.kind === "require-call") {
          throw new Error(
            `The bundle still imports "${imp.path}" through an unresolved optional require. Remove or replace the dependency that uses it, or install the module in dependencies so it is bundled.`,
          );
        }
        throw new Error(
          `The bundle still imports "${imp.path}". Installed integrations cannot load packages at run time; add it to dependencies so it is bundled.`,
        );
      }
    }

    for (const inputPath of Object.keys(result.metafile.inputs)) {
      if (inputPath.endsWith(".node")) {
        throw new Error(`Native add-ons cannot be shipped in an integration (${inputPath}).`);
      }
    }

    const bytes = readFileSync(outPath);
    if (bytes.byteLength > INTEGRATION_ARCHIVE_LIMITS.backendEntryBytes) {
      throw new Error(
        `${BACKEND_ENTRY_PATH} is ${bytes.byteLength} bytes, which exceeds the ${INTEGRATION_ARCHIVE_LIMITS.backendEntryBytes}-byte limit.`,
      );
    }

    const syntaxCheck = spawnSync(process.execPath, ["--check", outPath], {
      encoding: "utf8",
    });
    if (syntaxCheck.error) {
      throw new Error(`Failed to syntax-check ${BACKEND_ENTRY_PATH}: ${syntaxCheck.error.message}`);
    }
    if (syntaxCheck.status !== 0) {
      const detail = (
        syntaxCheck.stderr ||
        syntaxCheck.stdout ||
        `exit code ${syntaxCheck.status}`
      ).trim();
      throw new Error(`${BACKEND_ENTRY_PATH} failed syntax check:\n${detail}`);
    }

    const undeclared = undeclaredBundledPackages({
      source: absSource,
      metafile: result.metafile,
    });
    const [firstUndeclared] = undeclared;
    if (firstUndeclared) {
      const pkg = readProjectPackageJson(absSource);
      const devDeps = new Set(Object.keys(pkg?.devDependencies ?? {}));
      if (devDeps.has(firstUndeclared)) {
        throw new Error(
          `${firstUndeclared} is bundled but listed in devDependencies. Move it to dependencies so its licence is recorded in dist/licenses.json.`,
        );
      }
      throw new Error(
        `${firstUndeclared} is bundled but not listed in dependencies. Add it to dependencies so its licence is recorded in dist/licenses.json.`,
      );
    }

    const bundledSet = new Set<string>();
    for (const inputPath of Object.keys(result.metafile.inputs)) {
      const packageName = packageInfoForInput(absSource, inputPath)?.name;
      if (packageName) bundledSet.add(packageName);
    }

    const warnings = result.warnings
      .filter((warning) => SURFACED_WARNING_IDS.has(warning.id))
      .map(formatWarning);

    return {
      outFile: BACKEND_ENTRY_PATH,
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bundledPackages: [...bundledSet].sort(),
      warnings,
    };
  } catch (error) {
    rmSync(outPath, { force: true });
    if (options.sourcemap) {
      rmSync(mapPath, { force: true });
    }
    throw error;
  }
}
