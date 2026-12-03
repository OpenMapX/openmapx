import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

export interface Deprecation {
  since: string;
  sinceDate: string;
  removableFrom: string;
  removableAfter: string;
  note: string;
}

export interface DeprecatedUse {
  file: string;
  line: number;
  package: string;
  symbol: string;
  deprecation: Deprecation;
}

interface ApiMember {
  signature: string;
  modifiers?: string[];
  deprecated?: Deprecation;
}

interface ApiExport {
  kind: string;
  signature: string;
  modifiers?: string[];
  hostImplemented?: boolean;
  members?: Record<string, ApiMember>;
  deprecated?: Deprecation;
}

interface ApiReport {
  schemaVersion: number;
  package: string;
  governedBy: string;
  version: string;
  frozen: boolean;
  entries: Record<string, Record<string, ApiExport>>;
  referenced?: Record<string, ApiExport>;
}

const SDK_PACKAGES = ["@openmapx/integration-sdk", "@openmapx/web-sdk"] as const;
const SKIPPED_DIRS = new Set(["node_modules", "dist"]);

function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function referencedDeclarationName(key: string): string {
  if (key.startsWith('"')) {
    const endQuote = key.lastIndexOf('"');
    if (endQuote > 0 && key[endQuote + 1] === "@") return key.slice(0, endQuote + 1);
    return key;
  }
  const at = key.indexOf("@");
  return at === -1 ? key : key.slice(0, at);
}

export function formatDeprecationMessage(use: DeprecatedUse): string {
  const { since, removableFrom, removableAfter, note } = use.deprecation;
  return `${use.symbol} is deprecated since ${since}; it can be removed from ${removableFrom}, not before ${removableAfter}. ${note}`;
}

export function listSrcTypeScriptFiles(absSource: string): string[] {
  const srcDir = join(absSource, "src");
  if (!existsSync(srcDir)) return [];
  const results: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(fullPath);
      } else if (
        entry.isFile() &&
        (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
        !entry.name.endsWith(".d.ts")
      ) {
        results.push(toPosixPath(relative(absSource, fullPath)));
      }
    }
  };
  walk(srcDir);
  results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return results;
}

interface LoadedSdk {
  pkg: string;
  report: ApiReport;
  dirPrefixes: string[];
  memberDeprecations: Map<string, Map<string, Deprecation>>;
}

function indexMemberDeprecations(report: ApiReport): Map<string, Map<string, Deprecation>> {
  const byParent = new Map<string, Map<string, Deprecation>>();
  const recordMembers = (parentName: string, entry: ApiExport): void => {
    if (!entry.members) return;
    let map = byParent.get(parentName);
    for (const [memberKey, memberInfo] of Object.entries(entry.members)) {
      if (!memberInfo.deprecated) continue;
      if (!map) {
        map = new Map<string, Deprecation>();
        byParent.set(parentName, map);
      }
      map.set(memberKey, memberInfo.deprecated);
    }
  };
  for (const entryMap of Object.values(report.entries ?? {})) {
    for (const [name, entry] of Object.entries(entryMap)) {
      recordMembers(name, entry);
    }
  }
  for (const [key, entry] of Object.entries(report.referenced ?? {})) {
    recordMembers(referencedDeclarationName(key), entry);
  }
  return byParent;
}

function findInstalledPackageDir(absSource: string, pkg: string): string | null {
  let dir = absSource;
  while (true) {
    const candidate = join(dir, "node_modules", ...pkg.split("/"));
    if (existsSync(join(candidate, "package.json"))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function loadSdkReport(absSource: string, pkg: string): LoadedSdk | null {
  const installedDir = findInstalledPackageDir(absSource, pkg);
  if (!installedDir) return null;

  const req = createRequire(join(absSource, "package.json"));
  let reportPath: string;
  try {
    reportPath = req.resolve(`${pkg}/api-report.json`);
  } catch {
    throw new Error(`${pkg} is installed without api-report.json; install a published version.`);
  }
  const resolvedPkgDir = dirname(reportPath);
  if (realpathSync(resolvedPkgDir) !== realpathSync(installedDir)) {
    throw new Error(`${pkg} is installed without api-report.json; install a published version.`);
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as ApiReport;
  const dirPrefixes = [toPosixPath(installedDir).replace(/\/+$/, "")];
  const realInstalled = toPosixPath(realpathSync(installedDir)).replace(/\/+$/, "");
  if (realInstalled !== dirPrefixes[0]) dirPrefixes.push(realInstalled);
  const resolvedPosix = toPosixPath(resolvedPkgDir).replace(/\/+$/, "");
  if (!dirPrefixes.includes(resolvedPosix)) dirPrefixes.push(resolvedPosix);
  return {
    pkg,
    report,
    dirPrefixes,
    memberDeprecations: indexMemberDeprecations(report),
  };
}

function matchSdkSpecifier(
  specifier: string,
  sdks: readonly LoadedSdk[],
): { sdk: LoadedSdk; subpath: string } | null {
  for (const sdk of sdks) {
    if (specifier === sdk.pkg) return { sdk, subpath: "." };
    if (specifier.startsWith(`${sdk.pkg}/`)) {
      return { sdk, subpath: `./${specifier.slice(sdk.pkg.length + 1)}` };
    }
  }
  return null;
}

function lookupMemberDeprecation(
  sdk: LoadedSdk,
  parentName: string,
  memberName: string,
): Deprecation | undefined {
  const members = sdk.memberDeprecations.get(parentName);
  if (!members) return undefined;
  return (
    members.get(memberName) ??
    members.get(`${memberName}?`) ??
    members.get(`static ${memberName}`) ??
    members.get(`static ${memberName}?`) ??
    members.get(`protected ${memberName}`) ??
    members.get(`protected ${memberName}?`)
  );
}

function ownerSdkForFile(fileName: string, sdks: readonly LoadedSdk[]): LoadedSdk | null {
  const posix = toPosixPath(fileName);
  const realPosix = existsSync(fileName) ? toPosixPath(realpathSync(fileName)) : posix;
  for (const sdk of sdks) {
    const marker = `/node_modules/${sdk.pkg}/`;
    if (posix.includes(marker) || realPosix.includes(marker)) return sdk;
    for (const prefix of sdk.dirPrefixes) {
      if (posix.startsWith(`${prefix}/`) || realPosix.startsWith(`${prefix}/`)) return sdk;
    }
  }
  return null;
}

export function findDeprecatedUse(options: {
  source: string;
  files: readonly string[];
  members: boolean;
}): { uses: DeprecatedUse[]; skipped: string[] } {
  const absSource = resolve(options.source);
  const skipped: string[] = [];
  const loadedSdks: LoadedSdk[] = [];

  for (const pkg of SDK_PACKAGES) {
    const loaded = loadSdkReport(absSource, pkg);
    if (loaded) loadedSdks.push(loaded);
    else skipped.push(pkg);
  }

  if (loadedSdks.length === 0) {
    return { uses: [], skipped };
  }

  const uses: DeprecatedUse[] = [];
  const seen = new Set<string>();
  const record = (use: DeprecatedUse): void => {
    const key = `${use.file}\0${use.line}\0${use.package}\0${use.symbol}`;
    if (seen.has(key)) return;
    seen.add(key);
    uses.push(use);
  };

  const namespaceBindingsByFile = new Map<string, Set<string>>();

  for (const file of options.files) {
    const absFile = resolve(absSource, file);
    if (!existsSync(absFile)) continue;
    const relFile = toPosixPath(relative(absSource, absFile));
    const text = readFileSync(absFile, "utf8");
    const sourceFile = ts.createSourceFile(absFile, text, ts.ScriptTarget.Latest, true);
    const namespaces = new Map<string, { sdk: LoadedSdk; subpath: string }>();

    for (const stmt of sourceFile.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const matched = matchSdkSpecifier(stmt.moduleSpecifier.text, loadedSdks);
        if (!matched) continue;
        const bindings = stmt.importClause?.namedBindings;
        if (!bindings) continue;
        if (ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            const importedName = (element.propertyName ?? element.name).text;
            const dep = matched.sdk.report.entries[matched.subpath]?.[importedName]?.deprecated;
            if (!dep) continue;
            const { line } = sourceFile.getLineAndCharacterOfPosition(element.getStart(sourceFile));
            record({
              file: relFile,
              line: line + 1,
              package: matched.sdk.pkg,
              symbol: importedName,
              deprecation: dep,
            });
          }
        } else if (ts.isNamespaceImport(bindings)) {
          namespaces.set(bindings.name.text, matched);
        }
      } else if (
        ts.isExportDeclaration(stmt) &&
        stmt.moduleSpecifier &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        const matched = matchSdkSpecifier(stmt.moduleSpecifier.text, loadedSdks);
        if (!matched) continue;
        for (const element of stmt.exportClause.elements) {
          const importedName = (element.propertyName ?? element.name).text;
          const dep = matched.sdk.report.entries[matched.subpath]?.[importedName]?.deprecated;
          if (!dep) continue;
          const { line } = sourceFile.getLineAndCharacterOfPosition(element.getStart(sourceFile));
          record({
            file: relFile,
            line: line + 1,
            package: matched.sdk.pkg,
            symbol: importedName,
            deprecation: dep,
          });
        }
      }
    }

    if (namespaces.size > 0) {
      namespaceBindingsByFile.set(relFile, new Set(namespaces.keys()));
      const visitNamespace = (node: ts.Node): void => {
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
          const bound = namespaces.get(node.expression.text);
          if (bound) {
            const memberName = node.name.text;
            const dep = bound.sdk.report.entries[bound.subpath]?.[memberName]?.deprecated;
            if (dep) {
              const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
              record({
                file: relFile,
                line: line + 1,
                package: bound.sdk.pkg,
                symbol: memberName,
                deprecation: dep,
              });
            }
          }
        } else if (ts.isQualifiedName(node) && ts.isIdentifier(node.left)) {
          const bound = namespaces.get(node.left.text);
          if (bound) {
            const memberName = node.right.text;
            const dep = bound.sdk.report.entries[bound.subpath]?.[memberName]?.deprecated;
            if (dep) {
              const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
              record({
                file: relFile,
                line: line + 1,
                package: bound.sdk.pkg,
                symbol: memberName,
                deprecation: dep,
              });
            }
          }
        }
        ts.forEachChild(node, visitNamespace);
      };
      visitNamespace(sourceFile);
    }
  }

  if (options.members) {
    const tsconfigPath = join(absSource, "tsconfig.json");
    if (!existsSync(tsconfigPath)) {
      skipped.push("tsconfig.json");
    } else {
      const parseConfigHost: ts.ParseConfigFileHost = {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic(diagnostic) {
          throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
        },
      };
      const parsed = ts.getParsedCommandLineOfConfigFile(
        tsconfigPath,
        { noEmit: true, skipLibCheck: true },
        parseConfigHost,
      );
      if (parsed) {
        const program = ts.createProgram(parsed.fileNames, {
          ...parsed.options,
          noEmit: true,
          skipLibCheck: true,
        });
        const checker = program.getTypeChecker();

        for (const file of options.files) {
          const absFile = resolve(absSource, file);
          const relFile = toPosixPath(relative(absSource, absFile));
          const sourceFile =
            program.getSourceFile(absFile) ??
            (existsSync(absFile) ? program.getSourceFile(realpathSync(absFile)) : undefined);
          if (!sourceFile) continue;
          const fileNamespaces = namespaceBindingsByFile.get(relFile);

          const visitMember = (node: ts.Node): void => {
            if (ts.isPropertyAccessExpression(node)) {
              const isNamespaceAccess =
                fileNamespaces !== undefined &&
                ts.isIdentifier(node.expression) &&
                fileNamespaces.has(node.expression.text);
              if (!isNamespaceAccess) {
                const symbol = checker.getSymbolAtLocation(node.name);
                if (symbol) {
                  for (const decl of symbol.getDeclarations() ?? []) {
                    const declParent = decl.parent;
                    if (
                      !declParent ||
                      (!ts.isInterfaceDeclaration(declParent) &&
                        !ts.isClassDeclaration(declParent)) ||
                      !declParent.name
                    ) {
                      continue;
                    }
                    const owner = ownerSdkForFile(decl.getSourceFile().fileName, loadedSdks);
                    if (!owner) continue;
                    const parentName = declParent.name.text;
                    const memberName = node.name.text;
                    const dep = lookupMemberDeprecation(owner, parentName, memberName);
                    if (!dep) continue;
                    const { line } = sourceFile.getLineAndCharacterOfPosition(
                      node.getStart(sourceFile),
                    );
                    record({
                      file: relFile,
                      line: line + 1,
                      package: owner.pkg,
                      symbol: `${parentName}.${memberName}`,
                      deprecation: dep,
                    });
                    break;
                  }
                }
              }
            }
            ts.forEachChild(node, visitMember);
          };
          visitMember(sourceFile);
        }
      }
    }
  }

  return { uses, skipped };
}
