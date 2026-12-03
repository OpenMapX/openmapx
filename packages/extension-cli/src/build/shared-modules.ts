import {
  isSharedSpecifier,
  SHARED_MUI_SUBPATHS,
  SHARED_SPECIFIERS,
} from "@openmapx/web-sdk/shared";
import type { Plugin } from "esbuild";
import ts from "typescript";

export type SpecifierVerdict =
  | { kind: "shared" }
  | { kind: "refused"; message: string }
  | { kind: "other" };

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

export function sharedModulesPlugin(): Plugin {
  return {
    name: "openmapx-shared",
    setup(build) {
      build.onResolve({ filter: /^[^./]|^\.[^./]/ }, (args) => {
        if (args.kind === "entry-point") return;
        const verdict = classifySpecifier(args.path);
        if (verdict.kind === "refused") return { errors: [{ text: verdict.message }] };
        if (verdict.kind !== "shared") return;
        return args.kind === "import-statement"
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
  'const __omx=(s)=>{const r=globalThis.__openmapxShared,m=r==null?void 0:r[s];if(m==null)throw new Error("This OpenMapX version does not provide the shared module "+JSON.stringify(s)+" to installed integrations. Check webPlatform in manifest.json.");return m},__omxDefault=(m)=>"default" in m?m.default:m,__omxRequire=(s)=>{const m=__omx(s);if(!("default" in m)||m.__esModule)return m;const c={};for(const k in m)c[k]=m[k];return Object.defineProperty(c,"__esModule",{value:true})};';

const reservedNames = new Set(["__omx", "__omxDefault", "__omxRequire"]);

function hasReservedBinding(name: ts.BindingName): boolean {
  if (ts.isIdentifier(name)) return reservedNames.has(name.text);
  return name.elements.some(
    (element) => ts.isBindingElement(element) && hasReservedBinding(element.name),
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
  let body = "";
  let offset = 0;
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
      throw new Error("The names __omx, __omxDefault and __omxRequire are reserved for the build.");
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
      throw new Error("The names __omx, __omxDefault and __omxRequire are reserved for the build.");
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
    body += code.slice(offset, start) + code.slice(start, statement.end).replace(/[^\r\n]/g, " ");
    offset = statement.end;
  }
  return { head, body: body + code.slice(offset) };
}
