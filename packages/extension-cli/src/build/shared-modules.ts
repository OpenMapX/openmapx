import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import webSdkPackage from "@openmapx/web-sdk/package.json";
import {
  isSharedSpecifier,
  SHARED_MUI_SUBPATHS,
  SHARED_SPECIFIERS,
} from "@openmapx/web-sdk/shared";
import type { Plugin } from "esbuild";
import ts from "typescript";
import { packageInfoForInput } from "./backend.js";

export type SpecifierVerdict =
  | { kind: "shared" }
  | { kind: "refused"; message: string }
  | { kind: "other" };

export interface SharedModulesPluginOptions {
  source?: string;
  onWarning?: (warning: string) => void;
}

const HOST_SHARED_VERSIONS: Record<string, string> = {
  ...webSdkPackage.peerDependencies,
  "@openmapx/web-sdk": webSdkPackage.version,
};

function readPackageVersion(pkgJsonPath: string): string | null {
  if (!existsSync(pkgJsonPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.length > 0 ? parsed.version : null;
  } catch {
    return null;
  }
}

function parseSemverTriple(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function matchesVersionSpec(actual: string, expected: string): boolean {
  if (actual === expected) return true;
  if (!expected.startsWith("^")) return false;
  const actualParts = parseSemverTriple(actual);
  const expectedParts = parseSemverTriple(expected.slice(1));
  if (!actualParts || !expectedParts) return false;
  const [aMaj, aMin, aPat] = actualParts;
  const [eMaj, eMin, ePat] = expectedParts;
  if (eMaj === 0) return aMaj === 0 && aMin === eMin && aPat >= ePat;
  return aMaj === eMaj && (aMin > eMin || (aMin === eMin && aPat >= ePat));
}

function findNestedSharedVersion(
  resolveDir: string,
  absSource: string,
  depDir: string | undefined,
  lib: string,
): string | null {
  const topNodeModules = join(absSource, "node_modules");
  let dir = existsSync(resolveDir) ? realpathSync(resolveDir) : resolve(resolveDir);
  const insideTopNodeModules = dir === topNodeModules || dir.startsWith(`${topNodeModules}${sep}`);
  if (insideTopNodeModules) {
    while (true) {
      const candidateNm = join(dir, "node_modules");
      if (candidateNm === topNodeModules) break;
      const version = readPackageVersion(join(candidateNm, lib, "package.json"));
      if (version) return version;
      if (dir === absSource) break;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  }
  while (true) {
    const version = readPackageVersion(join(dir, "node_modules", lib, "package.json"));
    if (version) return version;
    if (depDir && dir === depDir) {
      const depParent = dirname(depDir);
      if (basename(depParent) === "node_modules") {
        const siblingVersion = readPackageVersion(join(depParent, lib, "package.json"));
        if (siblingVersion) return siblingVersion;
      }
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function packageName(specifier: string): string {
  return specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
}

const sharedPackages = new Set(SHARED_SPECIFIERS.map(packageName));

export function classifySpecifier(specifier: string): SpecifierVerdict {
  if (isSharedSpecifier(specifier)) return { kind: "shared" };
  const name = packageName(specifier);
  if (sharedPackages.has(name)) {
    let advice = `Import from "${name}".`;
    if (name === "@openmapx/web-sdk") {
      return {
        kind: "refused",
        message:
          '@openmapx/web-sdk has one entry point for installed UI. Import from "@openmapx/web-sdk".',
      };
    }
    if (name === "@mui/material") {
      const component = specifier.slice(name.length + 1).split("/")[0] ?? "";
      advice = SHARED_MUI_SUBPATHS.includes(component)
        ? `Import from "@mui/material/${component}".`
        : 'Import one component per module, for example "@mui/material/Box", or from "@mui/material/styles", "/utils" or "/colors".';
    }
    return {
      kind: "refused",
      message: `"${specifier}" is not provided to installed integrations. ${advice}`,
    };
  }
  const advice: Record<string, string> = {
    next: "The web app's framework is not available to installed UI. Use @openmapx/web-sdk.",
    "next-intl":
      "Use the translation hook from @openmapx/web-sdk; messages load under integrations.<id>.",
    "@openmapx/core": "Host internals. Use @openmapx/web-sdk.",
    "@openmapx/integration-framework": "Host internals. Use @openmapx/web-sdk.",
    "@openmapx/integration-sdk": "The backend SDK cannot be used in web code.",
  };
  const message = Object.hasOwn(advice, name) ? advice[name] : undefined;
  if (message) return { kind: "refused", message };
  if (specifier === "@mui/icons-material") {
    return {
      kind: "refused",
      message: "Import one icon per module, for example @mui/icons-material/Add.",
    };
  }
  return { kind: "other" };
}

export function sharedModulesPlugin(options: SharedModulesPluginOptions = {}): Plugin {
  const absSource = options.source
    ? existsSync(options.source)
      ? realpathSync(options.source)
      : resolve(options.source)
    : null;
  const warned = new Set<string>();
  return {
    name: "openmapx-shared",
    setup(build) {
      build.onResolve({ filter: /^[^./]|^\.[^./]/ }, (args) => {
        if (args.kind === "entry-point") return;
        const verdict = classifySpecifier(args.path);
        if (verdict.kind === "refused") return { errors: [{ text: verdict.message }] };
        if (verdict.kind !== "shared") return;
        if (absSource && options.onWarning && args.importer && args.resolveDir) {
          const depInfo = packageInfoForInput(absSource, relative(absSource, args.importer));
          if (depInfo) {
            const lib = packageName(args.path);
            const nestedVersion = findNestedSharedVersion(
              args.resolveDir,
              absSource,
              depInfo.dir,
              lib,
            );
            if (nestedVersion) {
              const projectVersion = readPackageVersion(
                join(absSource, "node_modules", lib, "package.json"),
              );
              const hostVersion =
                projectVersion ??
                (Object.hasOwn(HOST_SHARED_VERSIONS, lib) ? HOST_SHARED_VERSIONS[lib] : null);
              if (hostVersion && !matchesVersionSpec(nestedVersion, hostVersion)) {
                const key = `${depInfo.name}\0${lib}\0${nestedVersion}\0${hostVersion}`;
                if (!warned.has(key)) {
                  warned.add(key);
                  options.onWarning(
                    `Dependency "${depInfo.name}" has a nested "${lib}" (${nestedVersion}), which differs from the host version (${hostVersion}); using the host's "${lib}".`,
                  );
                }
              }
            }
          }
        }
        return args.kind === "import-statement" || args.kind === "dynamic-import"
          ? { path: args.path, external: true }
          : { path: args.path, namespace: "openmapx-shared" };
      });
      build.onLoad({ filter: /.*/, namespace: "openmapx-shared" }, (args) => ({
        contents: `module.exports = __omxRequire(${JSON.stringify(args.path)});`,
        loader: "js",
      }));
    },
  };
}

export const SHARED_PRELUDE =
  'const __omx=(s)=>{const r=globalThis.__openmapxShared,m=r==null?void 0:r[s];if(m==null)throw new Error("This OpenMapX version does not provide the shared module "+JSON.stringify(s)+" to installed integrations. Check webPlatform in manifest.json.");return m},__omxDefault=(m)=>"default" in m?m.default:m,__omxRequire=(s)=>{const m=__omx(s);if(!("default" in m)||m.__esModule)return m;const c={};for(const k in m)c[k]=m[k];return Object.defineProperty(c,"__esModule",{value:true})},__omxI=(s)=>Promise.resolve().then(()=>{const m=__omx(s);if("default" in m)return m;const c={__proto__:null};for(const k in m)c[k]=m[k];c.default=m;return c});';

const reservedNames = new Set(["__omx", "__omxDefault", "__omxRequire", "__omxI"]);

function hasReservedBinding(name: ts.BindingName): boolean {
  if (ts.isIdentifier(name)) return reservedNames.has(name.text);
  return name.elements.some(
    (element) => ts.isBindingElement(element) && hasReservedBinding(element.name),
  );
}

const UNSAFE_IN_GENERATED_CODE = new RegExp(`[<>${String.fromCharCode(0x2028, 0x2029)}]`, "g");

/** A string literal for generated code, with markup characters and line separators escaped. */
export function scriptStringLiteral(value: string): string {
  return JSON.stringify(value).replace(
    UNSAFE_IN_GENERATED_CODE,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function rewriteSharedImports(code: string): { head: string; body: string } {
  const file = ts.createSourceFile(
    "index.mjs",
    code,
    ts.ScriptTarget.ES2022,
    false,
    ts.ScriptKind.JS,
  );
  let head = "";
  const edits: { start: number; end: number; replacement: string }[] = [];
  for (const statement of file.statements) {
    if (
      (ts.isVariableStatement(statement) &&
        statement.declarationList.declarations.some((declaration) =>
          hasReservedBinding(declaration.name),
        )) ||
      ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
        statement.name &&
        reservedNames.has(statement.name.text))
    ) {
      throw new Error(
        "The names __omx, __omxDefault, __omxRequire and __omxI are reserved for the build.",
      );
    }
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
      throw new Error(
        `The bundle still imports ${JSON.stringify((statement.moduleSpecifier as ts.StringLiteral).text)}.`,
      );
    }
    if (!ts.isImportDeclaration(statement)) continue;
    const specifier = (statement.moduleSpecifier as ts.StringLiteral).text;
    if (classifySpecifier(specifier).kind !== "shared") {
      throw new Error(`The bundle still imports "${specifier}".`);
    }
    const read = `__omx(${JSON.stringify(specifier)})`;
    const clause = statement.importClause;
    const importedNames: string[] = clause?.name ? [clause.name.text] : [];
    const bindings = clause?.namedBindings;
    if (bindings) {
      importedNames.push(
        ...(ts.isNamespaceImport(bindings)
          ? [bindings.name.text]
          : bindings.elements.map((element) => element.name.text)),
      );
    }
    if (importedNames.some((name) => reservedNames.has(name))) {
      throw new Error(
        "The names __omx, __omxDefault, __omxRequire and __omxI are reserved for the build.",
      );
    }
    if (!clause) head += `${read};`;
    if (clause?.name) head += `const ${clause.name.text}=__omxDefault(${read});`;
    if (bindings && ts.isNamespaceImport(bindings)) head += `const ${bindings.name.text}=${read};`;
    if (bindings && ts.isNamedImports(bindings)) {
      const names: string[] = [];
      for (const element of bindings.elements) {
        const exported = element.propertyName ?? element.name;
        if (exported.text === "default") {
          head += `const ${element.name.text}=__omxDefault(${read});`;
        } else {
          const key = ts.isStringLiteral(exported) ? JSON.stringify(exported.text) : exported.text;
          names.push(key === element.name.text ? key : `${key}:${element.name.text}`);
        }
      }
      if (names.length) head += `const {${names.join(",")}}=${read};`;
    }
    const start = statement.getStart(file);
    edits.push({
      start,
      end: statement.end,
      replacement: code.slice(start, statement.end).replace(/[^\r\n]/g, " "),
    });
  }

  const visitDynamicImports = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1
    ) {
      const arg = node.arguments[0];
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
        const specifier = arg.text;
        if (classifySpecifier(specifier).kind !== "shared") {
          throw new Error(`The bundle still imports "${specifier}".`);
        }
        edits.push({
          start: node.expression.getStart(file),
          end: node.expression.end,
          replacement: "__omxI",
        });
      }
    }
    ts.forEachChild(node, visitDynamicImports);
  };
  visitDynamicImports(file);

  edits.sort((a, b) => a.start - b.start);
  let body = "";
  let offset = 0;
  for (const edit of edits) {
    body += code.slice(offset, edit.start) + edit.replacement;
    offset = edit.end;
  }
  return { head, body: body + code.slice(offset) };
}
