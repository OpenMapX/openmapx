import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import ts from "typescript";
import { assert, describe, expect, it } from "vitest";
import { OPS_KIND_POLICIES, OPS_OPERATION_KINDS } from "../packages/core/src/ops/contract";

const root = join(__dirname, "..");
interface Inventory {
  schemaVersion: number;
  callSites: string[];
  typedEffectRoles: Record<"api" | "data-manager", string[]>;
  trustedDataSourceKinds: string[];
  sourceUnions: Record<string, string[]>;
  businessEffects: Array<{
    id: string;
    callSiteIds: string[];
    semanticSources: string[];
    typedKinds: string[];
  }>;
  mounts: string[];
  providers: string[];
}
const inventory = JSON.parse(
  readFileSync(join(root, "scripts", "ops-authority-inventory.json"), "utf8"),
) as Inventory;

function productionTypescriptFiles(directory: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      if (name !== "__tests__") files.push(...productionTypescriptFiles(path));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      files.push(path);
    }
  }
  return files;
}

const PROCESS_MODULES = new Set([
  "node:child_process",
  "child_process",
  "execa",
  "node:cluster",
  "cluster",
]);
const PROCESSLESS_MODULES = new Set(
  ["zlib", "crypto", "fs", "stream"].flatMap((name) => [name, `node:${name}`]),
);
const UTIL_MODULES = new Set(["util", "node:util"]);
const MODULE_MODULES = new Set(["module", "node:module"]);

/** Where a local name comes from: a module, and the export it names (none for the whole module). */
interface ImportOrigin {
  module: string;
  exported?: string;
}

function requiredModule(expression: ts.Expression | undefined): string | undefined {
  return expression &&
    ts.isCallExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === "require" &&
    expression.arguments[0] &&
    ts.isStringLiteralLike(expression.arguments[0])
    ? expression.arguments[0].text
    : undefined;
}

/** The names a source file binds at module level to imports and `require()` calls. */
function importOrigins(source: ts.SourceFile): Map<string, ImportOrigin> {
  const origins = new Map<string, ImportOrigin>();
  const bind = (name: ts.BindingName, module: string) => {
    if (ts.isIdentifier(name)) {
      origins.set(name.text, { module });
    } else if (ts.isObjectBindingPattern(name)) {
      for (const element of name.elements) {
        const exported = element.propertyName ?? element.name;
        if (ts.isIdentifier(element.name) && ts.isIdentifier(exported))
          origins.set(element.name.text, { module, exported: exported.text });
      }
    }
  };
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const module = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      // Types start nothing.
      if (clause?.isTypeOnly) continue;
      // A default import is treated as the whole module, as with esModuleInterop.
      if (clause?.name) bind(clause.name, module);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        bind(bindings.name, module);
      } else if (bindings) {
        for (const element of bindings.elements.filter((element) => !element.isTypeOnly))
          origins.set(element.name.text, {
            module,
            exported: (element.propertyName ?? element.name).text,
          });
      }
    } else if (
      ts.isImportEqualsDeclaration(statement) &&
      ts.isExternalModuleReference(statement.moduleReference) &&
      ts.isStringLiteral(statement.moduleReference.expression)
    ) {
      bind(statement.name, statement.moduleReference.expression.text);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const module = requiredModule(declaration.initializer);
        if (module) bind(declaration.name, module);
      }
    }
  }
  return origins;
}

/** Climbs member accesses, so `cp.spawn` and `cp["spawn"]` are seen whole. */
function accessChainTop(node: ts.Expression): ts.Expression {
  let top = node;
  while (
    (ts.isPropertyAccessExpression(top.parent) || ts.isElementAccessExpression(top.parent)) &&
    top.parent.expression === top
  ) {
    top = top.parent;
  }
  return top;
}

function isModuleLevelDeclaration(node: ts.Node): boolean {
  return (
    ts.isVariableDeclaration(node) &&
    ts.isVariableDeclarationList(node.parent) &&
    ts.isVariableStatement(node.parent.parent) &&
    ts.isSourceFile(node.parent.parent.parent)
  );
}

/** True where an identifier reads the value of a binding, not where it declares or names one. */
function isValueReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  if (ts.isExportSpecifier(parent)) {
    // `export { x } from "m"` names m's export, not a local binding.
    if (parent.parent.parent.moduleSpecifier) return false;
    return (parent.propertyName ?? parent.name) === node;
  }
  if (
    ts.isImportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isImportEqualsDeclaration(parent) ||
    ts.isQualifiedName(parent)
  ) {
    return false;
  }
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  if ("name" in parent && (parent as ts.NamedDeclaration).name === node) return false;
  for (let ancestor: ts.Node = parent; !ts.isSourceFile(ancestor); ancestor = ancestor.parent) {
    if (ts.isTypeNode(ancestor)) return false;
  }
  return true;
}

/**
 * The names a local module exports that are process functions themselves: a
 * re-export from a process module, or a binding of one exported as it is or
 * under another name. A function that wraps one is not among them; the call
 * inside it is counted in its own module.
 */
function localProcessExports(sourceText: string): Set<string> {
  const source = ts.createSourceFile("local.ts", sourceText, ts.ScriptTarget.Latest, true);
  const processNames = new Set(
    [...importOrigins(source)]
      .filter(([, origin]) => PROCESS_MODULES.has(origin.module))
      .map(([name]) => name),
  );
  const refersToProcess = (node: ts.Node): boolean =>
    (ts.isIdentifier(node) && processNames.has(node.text) && isValueReference(node)) ||
    (!ts.isFunctionLike(node) && ts.forEachChild(node, refersToProcess) === true);
  const exported = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      const specifier = statement.moduleSpecifier;
      const clause = statement.exportClause;
      if (specifier && ts.isStringLiteral(specifier)) {
        if (!PROCESS_MODULES.has(specifier.text)) continue;
        if (!clause) exported.add("*");
        else if (ts.isNamedExports(clause))
          for (const element of clause.elements) exported.add(element.name.text);
      } else if (clause && ts.isNamedExports(clause)) {
        for (const element of clause.elements)
          if (processNames.has((element.propertyName ?? element.name).text))
            exported.add(element.name.text);
      }
    } else if (
      ts.isVariableStatement(statement) &&
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      for (const declaration of statement.declarationList.declarations) {
        const initializer = declaration.initializer;
        if (
          ts.isIdentifier(declaration.name) &&
          initializer &&
          !ts.isFunctionLike(initializer) &&
          refersToProcess(initializer)
        ) {
          exported.add(declaration.name.text);
        }
      }
    }
  }
  return exported;
}

/**
 * The `<path>|<callee>|<ordinal>|<target>|` prefixes of the places in one
 * source file that can start a process. The scan fails closed on references
 * rather than on call shapes:
 *
 * - Every reference to a binding of a process module (`child_process`,
 *   `execa`, `cluster`, under any import or `require` form) counts, and so
 *   does every reference to a promisified function. A reference that is
 *   called (directly, through `.call`, `.apply` or a computed member, or as a
 *   template tag) is keyed by its callee and first argument; any other
 *   reference (an alias, destructuring, an argument, an export) is keyed by
 *   its expression with the target `reference`.
 * - A module reference the scan cannot follow counts at that reference: a
 *   dynamic `import()` of a process module, a `require` (or a function made
 *   by `createRequire`) of a process module outside a module-level binding,
 *   or of a module it cannot read, a dynamic `import()` of a computed
 *   specifier, and a re-export from a process module. `createRequire` is
 *   recognised under any local name and through a namespace import of
 *   `node:module`. The production scan exempts only the computed imports
 *   that load integration code (`INTEGRATION_LOADERS`).
 * - Any other string that names a process module counts where it stands,
 *   keyed by the call it is an argument of (`module.require`, an aliased
 *   `require`) or as `literal`, unless it is in a type or a module
 *   declaration.
 * - A name imported from a local module that re-exports a process function
 *   is followed one level, given `readLocalModule`, and counts like a direct
 *   import; its re-export counts in that module too. A function that wraps a
 *   process function is counted at the call inside it, not at its callers.
 * - The injected `runner` counts where it is called.
 *
 * A promisified function counts unless the file's own imports show that it
 * comes from a module that starts no process (compression, crypto, file
 * system, streams): an alias, a bound function, a local re-export or anything
 * else whose origin the scan cannot see counts. A promisified function that
 * no variable names counts at the `promisify` call itself.
 */
function processCallSitesIn(
  relativePath: string,
  sourceText: string,
  readLocalModule?: (specifier: string) => string | undefined,
): string[] {
  const source = ts.createSourceFile(relativePath, sourceText, ts.ScriptTarget.Latest, true);
  const origins = importOrigins(source);
  const processCallees = new Set(["runner"]);
  const processModules = new Set<string>();
  /** Bindings whose every reference counts; `runner` is a parameter name, not a binding. */
  const processBindings = new Set<string>();
  const localExports = new Map<string, Set<string>>();
  const processExportsOf = (specifier: string): Set<string> => {
    let exported = localExports.get(specifier);
    if (!exported) {
      const text = specifier.startsWith(".") ? readLocalModule?.(specifier) : undefined;
      exported = text === undefined ? new Set() : localProcessExports(text);
      localExports.set(specifier, exported);
    }
    return exported;
  };
  for (const [name, origin] of origins) {
    if (PROCESS_MODULES.has(origin.module)) {
      if (origin.exported === undefined) processModules.add(name);
      else processCallees.add(name);
      processBindings.add(name);
    } else if (origin.exported !== undefined) {
      const exported = processExportsOf(origin.module);
      if (exported.has(origin.exported) || exported.has("*")) {
        processCallees.add(name);
        processBindings.add(name);
      }
    }
  }
  const isProcessModule = (expression: ts.Expression): boolean =>
    ts.isIdentifier(expression)
      ? processModules.has(expression.text)
      : PROCESS_MODULES.has(requiredModule(expression) ?? "");
  const isPromisify = (expression: ts.Expression): boolean => {
    if (ts.isPropertyAccessExpression(expression)) return expression.name.text === "promisify";
    if (!ts.isIdentifier(expression)) return false;
    const origin = origins.get(expression.text);
    return (
      expression.text === "promisify" ||
      (origin !== undefined && UTIL_MODULES.has(origin.module) && origin.exported === "promisify")
    );
  };
  const startsNoProcess = (expression: ts.Expression | undefined): boolean => {
    if (!expression) return false;
    if (ts.isIdentifier(expression)) {
      const origin = origins.get(expression.text);
      return (
        origin !== undefined &&
        origin.exported !== undefined &&
        PROCESSLESS_MODULES.has(origin.module)
      );
    }
    if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) {
      const origin = origins.get(expression.expression.text);
      return (
        origin !== undefined &&
        origin.exported === undefined &&
        PROCESSLESS_MODULES.has(origin.module)
      );
    }
    return false;
  };
  const unnamedPromisifications = new Set<ts.CallExpression>();
  /** What is promisified is followed through the promisified function instead. */
  const promisifiedArguments = new Set<ts.Node>();
  /** Functions `createRequire` made; calling one loads a module like `require`. */
  const requireFunctions = new Set(["require"]);
  const isCreateRequire = (expression: ts.Expression): boolean => {
    if (ts.isIdentifier(expression)) {
      const origin = origins.get(expression.text);
      return origin === undefined
        ? expression.text === "createRequire"
        : MODULE_MODULES.has(origin.module) && origin.exported === "createRequire";
    }
    if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) {
      const origin = origins.get(expression.expression.text);
      return (
        expression.name.text === "createRequire" &&
        origin !== undefined &&
        origin.exported === undefined &&
        MODULE_MODULES.has(origin.module)
      );
    }
    return false;
  };
  const findPromisifications = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      isPromisify(node.expression) &&
      !startsNoProcess(node.arguments[0])
    ) {
      const parent = node.parent;
      const argument = node.arguments[0];
      if (argument) promisifiedArguments.add(argument);
      if (
        ts.isVariableDeclaration(parent) &&
        parent.initializer === node &&
        ts.isIdentifier(parent.name)
      ) {
        processCallees.add(parent.name.text);
        processBindings.add(parent.name.text);
      } else {
        unnamedPromisifications.add(node);
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      isCreateRequire(node.initializer.expression)
    ) {
      requireFunctions.add(node.name.text);
    }
    ts.forEachChild(node, findPromisifications);
  };
  findPromisifications(source);
  const withinPromisifiedArgument = (node: ts.Node): boolean => {
    for (let ancestor: ts.Node = node; !ts.isSourceFile(ancestor); ancestor = ancestor.parent) {
      if (promisifiedArguments.has(ancestor)) return true;
    }
    return false;
  };
  /** `require(...)`, `import(...)` and calls of functions `createRequire` made. */
  const isModuleLoad = (node: ts.CallExpression): boolean =>
    node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && requireFunctions.has(node.expression.text)) ||
    (ts.isCallExpression(node.expression) && isCreateRequire(node.expression.expression));
  const ordinals = new Map<string, number>();
  const discovered: string[] = [];
  const recordedCalls = new Set<ts.Node>();
  const textOf = (node: ts.Node | undefined): string =>
    node === undefined
      ? "missing"
      : ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)
        ? node.text
        : node.getText(source);
  const record = (callee: string, target: string, ordinalKey = callee) => {
    const ordinal = (ordinals.get(ordinalKey) ?? 0) + 1;
    ordinals.set(ordinalKey, ordinal);
    discovered.push(`${relativePath}|${callee}|${ordinal}|${target}|`);
  };
  const recordCall = (call: ts.CallExpression) => {
    recordedCalls.add(call);
    record(call.expression.getText(source), textOf(call.arguments[0]));
  };
  /**
   * Counts `expression` where it is used: as a callee, as a template tag, or
   * otherwise under `callee` (its own text by default) with the target `reference`.
   */
  const recordUse = (expression: ts.Expression, reference: string, callee?: string) => {
    const top = accessChainTop(expression);
    const parent = top.parent;
    if (ts.isCallExpression(parent) && parent.expression === top) {
      if (!recordedCalls.has(parent)) recordCall(parent);
    } else if (ts.isTaggedTemplateExpression(parent) && parent.tag === top) {
      const template = parent.template;
      record(
        top.getText(source),
        ts.isNoSubstitutionTemplateLiteral(template) ? template.text : template.getText(source),
      );
    } else {
      const name = callee ?? top.getText(source);
      record(name, reference, `${name}|${reference}`);
    }
  };
  /** Module names the scan already follows or counts as a module reference. */
  const understoodModuleNames = new Set<ts.Node>();
  const isProcessModuleName = (node: ts.Node): node is ts.StringLiteralLike =>
    ts.isStringLiteralLike(node) && PROCESS_MODULES.has(node.text);
  const withinTypeOrModuleDeclaration = (node: ts.Node): boolean => {
    for (let ancestor: ts.Node = node; !ts.isSourceFile(ancestor); ancestor = ancestor.parent) {
      if (ts.isTypeNode(ancestor) || ts.isModuleDeclaration(ancestor)) return true;
    }
    return false;
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      understoodModuleNames.add(node.moduleSpecifier);
    } else if (ts.isExternalModuleReference(node)) {
      understoodModuleNames.add(node.expression);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      understoodModuleNames.add(node.moduleSpecifier);
    }
    if (ts.isCallExpression(node) && isModuleLoad(node) && node.arguments[0]) {
      understoodModuleNames.add(node.arguments[0]);
    }
    if (
      isProcessModuleName(node) &&
      !understoodModuleNames.has(node) &&
      !withinTypeOrModuleDeclaration(node)
    ) {
      // A loader the scan does not know (`module.require`, an aliased
      // `require`), or a name kept for later use.
      const parent = node.parent;
      const callee =
        ts.isCallExpression(parent) && parent.arguments.includes(node as ts.Expression)
          ? parent.expression.getText(source)
          : "literal";
      record(callee, node.text);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source);
      const basename = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : callee;
      if (
        processCallees.has(basename) ||
        isProcessModule(node.expression) ||
        (ts.isPropertyAccessExpression(node.expression) &&
          isProcessModule(node.expression.expression)) ||
        unnamedPromisifications.has(node)
      ) {
        recordCall(node);
      } else if (isModuleLoad(node) && !withinPromisifiedArgument(node)) {
        const loaded = node.arguments[0];
        const literal = loaded !== undefined && ts.isStringLiteralLike(loaded);
        // A module-level `require` binding is followed through its references.
        const followed =
          requiredModule(node) !== undefined && isModuleLevelDeclaration(node.parent);
        if (!followed && (literal ? PROCESS_MODULES.has(loaded.text) : loaded !== undefined)) {
          recordUse(node, textOf(loaded), node.expression.getText(source));
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const module = node.moduleSpecifier.text;
      const clause = node.exportClause;
      const exported = processExportsOf(module);
      const reexportsProcess =
        PROCESS_MODULES.has(module) ||
        (exported.size > 0 &&
          (!clause ||
            (ts.isNamedExports(clause) &&
              clause.elements.some(
                (element) =>
                  exported.has("*") || exported.has((element.propertyName ?? element.name).text),
              ))));
      if (reexportsProcess) record("export", module);
    } else if (
      ts.isIdentifier(node) &&
      processBindings.has(node.text) &&
      isValueReference(node) &&
      !withinPromisifiedArgument(node)
    ) {
      recordUse(node, "reference");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return discovered.sort();
}

/**
 * The computed `import()`s that load integration code into the API's own
 * process. They start no process, and no owner the inventory permits would
 * describe them truthfully. Each is named by its file, its key without the
 * ordinal, the call around it (`marker`) and how often it occurs; any other
 * computed import is reported.
 */
const INTEGRATION_LOADERS = [
  {
    path: "apps/api/src/integration-host.ts",
    key: "import|specifier",
    marker: "runInIntegrationScope(scope, () => import(specifier))",
    count: 2,
  },
  {
    // A built-in's validate-config module, asked before a configuration save.
    path: "apps/api/src/integration-host.ts",
    key: "import|backendEntryImportSpecifier(entryPoint)",
    marker: "import(backendEntryImportSpecifier(entryPoint))",
    count: 1,
  },
];

function withoutIntegrationLoaders(prefixes: string[]): { kept: string[]; exempted: number } {
  const remaining = new Map(
    INTEGRATION_LOADERS.map((loader) => [`${loader.path}|${loader.key}`, loader.count]),
  );
  const kept: string[] = [];
  let exempted = 0;
  for (const prefix of [...prefixes].sort(byOrdinal)) {
    const [path, callee, , target] = prefix.split("|");
    const key = `${path}|${callee}|${target}`;
    const left = remaining.get(key) ?? 0;
    if (left > 0) {
      remaining.set(key, left - 1);
      exempted += 1;
    } else {
      kept.push(prefix);
    }
  }
  return { kept: kept.sort(), exempted };
}

/** Earlier ordinals first, so the known loaders are the first ones a file has. */
function byOrdinal(a: string, b: string): number {
  return Number(a.split("|")[2]) - Number(b.split("|")[2]) || a.localeCompare(b);
}

function discoverProcessCallSites(): { callSites: string[]; exemptedLoaders: number } {
  const files = ["apps/api/src", "services/data-manager/src", "packages/core/src"]
    .map((directory) => join(root, directory))
    .flatMap(productionTypescriptFiles)
    .sort();
  const discovered: string[] = [];
  let exemptedLoaders = 0;
  for (const path of files) {
    const relativePath = path.slice(root.length + 1);
    const readLocalModule = (specifier: string): string | undefined => {
      const base = join(dirname(path), specifier.replace(/\.js$/, ""));
      const found = [base, `${base}.ts`, join(base, "index.ts")].find(
        (candidate) => candidate.endsWith(".ts") && statExists(candidate),
      );
      return found === undefined ? undefined : readFileSync(found, "utf8");
    };
    const { kept, exempted } = withoutIntegrationLoaders(
      processCallSitesIn(relativePath, readFileSync(path, "utf8"), readLocalModule),
    );
    exemptedLoaders += exempted;
    for (const prefix of kept) {
      const expected = inventory.callSites.find((entry) => entry.startsWith(prefix));
      discovered.push(expected ?? `${prefix}UNCLASSIFIED|UNCLASSIFIED`);
    }
  }
  return { callSites: discovered.sort(), exemptedLoaders };
}

function discoverAuthorityMounts(): string[] {
  const discovered: string[] = [];
  for (const service of readdirSync(join(root, "services"))) {
    const manifestPath = join(root, "services", service, "service.json");
    if (!statExists(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      bindMounts?: Array<{ source: string; target: string; readOnly?: boolean }>;
    };
    for (const mount of manifest.bindMounts ?? []) {
      const authorityShape = `${mount.source}\n${mount.target}`;
      if (
        mount.source === "@docker-socket" ||
        authorityShape.includes("docker.sock") ||
        authorityShape.includes("OPENMAPX_HOST_DIR") ||
        authorityShape.includes("OPENMAPX_DOCKER_CONFIG_DIR") ||
        /(?:^|\/)\.docker(?:\/|$)/.test(authorityShape)
      ) {
        discovered.push(
          `${service}|${mount.source}|${mount.target}|${String(mount.readOnly ?? true)}`,
        );
      }
    }
  }
  return discovered.sort();
}

function statExists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function discoverDockerProviders(): string[] {
  const discovered: string[] = [];
  const files = readdirRecursive(join(root, "services")).filter((path) =>
    /\.(?:ya?ml|json|toml)$/.test(path),
  );
  for (const path of files) {
    const source = readFileSync(path, "utf8");
    const marker = "unix:///var/run/docker.sock";
    const count = source.split(marker).length - 1;
    if (count > 0) discovered.push(`${path.slice(root.length + 1)}|${marker}|${count}`);
  }
  return discovered.sort();
}

function readdirRecursive(directory: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(directory)) {
    if (name === "node_modules") continue;
    const path = join(directory, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) files.push(...readdirRecursive(path));
    else if (stat.isFile()) files.push(path);
  }
  return files;
}

/** The file and optional symbol of a `path#symbol` source id; the test fails on an id without a file. */
function sourceIdParts(sourceId: string): [relativePath: string, symbol: string | undefined] {
  const [relativePath, symbol] = sourceId.split("#");
  assert(relativePath, `${sourceId} names no source file`);
  return [relativePath, symbol];
}

function sourceSymbolExists(sourceId: string): boolean {
  const [relativePath, symbol] = sourceIdParts(sourceId);
  const path = join(root, relativePath);
  if (!statExists(path)) return false;
  if (!symbol) return true;
  const source = ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  return source.statements.some((statement) => {
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)) &&
      statement.name?.text === symbol
    ) {
      return true;
    }
    return (
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some(
        (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === symbol,
      )
    );
  });
}

function readLiteralUnion(sourceId: string): string[] {
  const [relativePath, symbol] = sourceIdParts(sourceId);
  const path = join(root, relativePath);
  const source = ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const alias = source.statements.find(
    (statement): statement is ts.TypeAliasDeclaration =>
      ts.isTypeAliasDeclaration(statement) && statement.name.text === symbol,
  );
  if (!alias) return [];
  const nodes = ts.isUnionTypeNode(alias.type) ? alias.type.types : [alias.type];
  return nodes.flatMap((node) =>
    ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal) ? [node.literal.text] : [],
  );
}

describe("production authority inventory", () => {
  // Parsing production TypeScript in the API, Data Manager and core can exceed
  // the default timeout on busy runners.
  it("compares the exact bidirectional process-callsite/effect/owner set", {
    timeout: 60_000,
  }, () => {
    expect(inventory.schemaVersion).toBe(2);
    const { callSites, exemptedLoaders } = discoverProcessCallSites();
    expect(callSites).toEqual([...inventory.callSites].sort());
    expect(exemptedLoaders).toBe(INTEGRATION_LOADERS.reduce((sum, { count }) => sum + count, 0));
    for (const { path, marker, count } of INTEGRATION_LOADERS) {
      expect(readFileSync(join(root, path), "utf8").split(marker).length - 1, path).toBe(count);
    }
    for (const entry of inventory.callSites) {
      const [path, , , , owner, effectId] = entry.split("|");
      const owners = ["ops-agent", "data-manager-worker", "transitous-runner"];
      if (path?.includes("/__fixtures__/")) owners.push("test-fixture");
      expect(owners).toContain(owner);
      expect(effectId).toMatch(/^[a-z][A-Za-z0-9.-]+$/);
    }
  });

  it("counts a promisified process function and not a promisified function that starts no process", () => {
    const sourceText = [
      'import * as childProcess from "node:child_process";',
      'import { execFile } from "node:child_process";',
      'import { promisify } from "node:util";',
      'import { gzip } from "node:zlib";',
      "const execFileAsync = promisify(execFile);",
      "const execAsync = promisify(childProcess.exec);",
      "const gzipAsync = promisify(gzip);",
      'await execFileAsync("git", ["status"]);',
      'await execAsync("ls");',
      "await gzipAsync(bytes);",
    ].join("\n");
    expect(processCallSitesIn("apps/api/src/example.ts", sourceText)).toEqual([
      "apps/api/src/example.ts|execAsync|1|ls|",
      "apps/api/src/example.ts|execFileAsync|1|git|",
    ]);
  });

  const promisified = (...lines: string[]) =>
    processCallSitesIn(
      "apps/api/src/example.ts",
      ['import { promisify } from "node:util";', ...lines, 'await run("ls");'].join("\n"),
    );

  it.each([
    [
      "a function of a default import",
      'import cp from "node:child_process";',
      "const run = promisify(cp.spawn);",
    ],
    [
      "a function of an import = require",
      'import cp = require("child_process");',
      "const run = promisify(cp.execFile);",
    ],
    ["a function of a require() call", "", 'const run = promisify(require("child_process").exec);'],
    [
      "a function re-exported through a local module",
      'import { execFile } from "./proc";',
      "const run = promisify(execFile);",
    ],
    [
      "a bound function",
      'import { execFile } from "node:child_process";',
      "const run = promisify(execFile.bind(null));",
    ],
    ["an identifier of unknown origin", "", "const run = promisify(somethingElse);"],
  ])("counts the promisification of %s", (_form, importLine, declaration) => {
    expect(promisified(importLine, declaration)).toEqual(["apps/api/src/example.ts|run|1|ls|"]);
  });

  it("counts the promisification of a local alias, and the alias itself", () => {
    expect(
      promisified(
        'import { execFile } from "node:child_process";',
        "const f = execFile;\nconst run = promisify(f);",
      ),
    ).toEqual([
      "apps/api/src/example.ts|execFile|1|reference|",
      "apps/api/src/example.ts|run|1|ls|",
    ]);
  });

  const sites = (...lines: string[]) =>
    processCallSitesIn("apps/api/src/example.ts", lines.join("\n"));

  it.each([
    [
      "a local alias of a named import",
      ['import { execFile } from "node:child_process";', "const run = execFile;", 'run("ls");'],
      ["execFile|1|reference"],
    ],
    [
      "destructuring from a namespace import",
      ['import * as cp from "node:child_process";', "const { spawn } = cp;", 'spawn("ls");'],
      ["cp|1|reference"],
    ],
    [
      "destructuring from a default import",
      ['import cp from "child_process";', "const { spawn } = cp;", 'spawn("ls");'],
      ["cp|1|reference"],
    ],
    [
      "a member alias",
      ['import * as cp from "node:child_process";', "const run = cp.execFile;", 'run("ls");'],
      ["cp.execFile|1|reference"],
    ],
    [
      "a function passed on as an argument",
      ['import { spawn } from "node:child_process";', "retry(spawn, 3);"],
      ["spawn|1|reference"],
    ],
    [
      "a local re-export of a process function",
      ['import { spawn } from "node:child_process";', "export { spawn as start };"],
      ["spawn|1|reference"],
    ],
    [
      ".call",
      ['import { execFile } from "node:child_process";', 'execFile.call(null, "ls");'],
      ["execFile.call|1|null"],
    ],
    [
      ".apply",
      ['import { execFile } from "node:child_process";', 'execFile.apply(null, ["ls"]);'],
      ["execFile.apply|1|null"],
    ],
    [
      "computed member access",
      ['import * as cp from "node:child_process";', 'cp["spawn"]("ls");'],
      ['cp["spawn"]|1|ls'],
    ],
    ["execa's template tag", ['import { $ } from "execa";', "await $`ls -la`;"], ["$|1|ls -la"]],
    [
      "cluster.fork",
      ['import cluster from "node:cluster";', "cluster.fork();"],
      ["cluster.fork|1|missing"],
    ],
    [
      "a named import of cluster",
      ['import { fork } from "cluster";', "fork();"],
      ["fork|1|missing"],
    ],
    [
      "a dynamic import of a process module",
      ['const cp = await import("node:child_process");', 'cp.spawn("x");'],
      ["import|1|node:child_process"],
    ],
    [
      "a function-scoped require of a process module",
      ["function start() {", '  const cp = require("child_process");', '  cp.spawn("x");', "}"],
      ["require|1|child_process"],
    ],
    [
      "createRequire called at once",
      [
        'import { createRequire } from "node:module";',
        'createRequire(import.meta.url)("node:child_process").spawn("x");',
      ],
      ['createRequire(import.meta.url)("node:child_process").spawn|1|x'],
    ],
    [
      "a function made by createRequire",
      [
        'import { createRequire } from "node:module";',
        "const load = createRequire(import.meta.url);",
        'const cp = load("child_process");',
      ],
      ["load|1|child_process"],
    ],
    [
      "a require whose module the scan cannot read",
      ["const name = pick();", "const loaded = require(name);"],
      ["require|1|name"],
    ],
    [
      "a function made by createRequire with a module the scan cannot read",
      [
        'import { createRequire } from "node:module";',
        "const load = createRequire(import.meta.url);",
        "load(pick());",
      ],
      ["load|1|pick()"],
    ],
    [
      "a re-export of a process module",
      ['export { spawn } from "node:child_process";'],
      ["export|1|node:child_process"],
    ],
    ["a wholesale re-export of a process module", ['export * from "execa";'], ["export|1|execa"]],
    [
      "a dynamic import of a computed specifier",
      ['const m = "node:child_" + "process";', "await import(m);"],
      ["import|1|m"],
    ],
    [
      "a function made by a renamed createRequire",
      [
        'import { createRequire as mk } from "node:module";',
        "const load = mk(import.meta.url);",
        'load("child_process");',
      ],
      ["load|1|child_process"],
    ],
    [
      "createRequire through a namespace import",
      [
        'import * as mod from "node:module";',
        'mod.createRequire(import.meta.url)("child_process");',
      ],
      ["mod.createRequire(import.meta.url)|1|child_process"],
    ],
    ["an aliased require", ["const r = require;", 'r("child_process");'], ["r|1|child_process"]],
    ["module.require", ['module.require("child_process");'], ["module.require|1|child_process"]],
    [
      "process.mainModule.require",
      ['process.mainModule.require("node:cluster");'],
      ["process.mainModule.require|1|node:cluster"],
    ],
    [
      "a process module named in a string",
      ['const name = "execa";', "load(name);"],
      ["literal|1|execa"],
    ],
  ])("counts %s", (_form, lines, expected) => {
    expect(sites(...lines)).toEqual(expected.map((site) => `apps/api/src/example.ts|${site}|`));
  });

  it.each([
    ["a type-only import", ['import type { ExecaError } from "execa";', "let e: ExecaError;"]],
    [
      "a type position of a value import",
      [
        'import { execa, type Options } from "execa";',
        "const o: Options = {};",
        "type T = typeof execa;",
      ],
    ],
    [
      "a property that shares a process function's name",
      ['import { spawn } from "cluster";', "x.spawn = 1;"],
    ],
    ["a literal require of another module", ['const fs = require("node:fs");']],
    [
      "a function made by createRequire loading another module",
      [
        'import { createRequire } from "node:module";',
        "const load = createRequire(import.meta.url);",
        'load("@mapbox/glyph-pbf-composite");',
        'load.resolve("zod");',
      ],
    ],
    [
      "a process module named in a type or a module declaration",
      ['type C = typeof import("node:child_process");', 'declare module "execa" {}'],
    ],
  ])("does not count %s", (_form, lines) => {
    expect(sites(...lines)).toEqual([]);
  });

  it("counts a process module that a followed import or require names once, at its use", () => {
    expect(
      sites(
        'import { spawn } from "node:child_process";',
        'const cp = require("child_process");',
        'spawn("a");',
        'cp.exec("b");',
      ),
    ).toEqual(["apps/api/src/example.ts|cp.exec|1|b|", "apps/api/src/example.ts|spawn|1|a|"]);
  });

  describe("computed imports that load integration code", () => {
    const host = "apps/api/src/integration-host.ts";
    const loader = "runInIntegrationScope(scope, () => import(specifier))";

    it("exempts exactly the known loaders and reports any further computed import", () => {
      const discovered = processCallSitesIn(
        host,
        [`await ${loader};`, `await ${loader};`, `await ${loader};`].join("\n"),
      );
      expect(discovered).toHaveLength(3);
      expect(withoutIntegrationLoaders(discovered)).toEqual({
        kept: [`${host}|import|3|specifier|`],
        exempted: 2,
      });
    });

    it("exempts no computed import in another file", () => {
      const other = "apps/api/src/other.ts";
      const discovered = processCallSitesIn(other, `await ${loader};`);
      expect(withoutIntegrationLoaders(discovered)).toEqual({ kept: discovered, exempted: 0 });
    });
  });

  describe("functions re-exported through a local module", () => {
    const modules: Record<string, string> = {
      "./proc": 'export { execFile } from "node:child_process";',
      "./alias": 'import { spawn } from "node:child_process";\nexport const start = spawn;',
      "./wrapper":
        'import { execa } from "execa";\nexport function convert() { return execa("osmium"); }',
    };
    const read = (specifier: string) => modules[specifier];
    const consumer = (...lines: string[]) =>
      processCallSitesIn("apps/api/src/consumer.ts", lines.join("\n"), read);

    it("follows a re-export one level, to the call in the importing module", () => {
      expect(consumer('import { execFile } from "./proc";', 'execFile("ls");')).toEqual([
        "apps/api/src/consumer.ts|execFile|1|ls|",
      ]);
    });

    it("follows an exported alias one level", () => {
      expect(consumer('import { start as go } from "./alias";', 'go("ls");')).toEqual([
        "apps/api/src/consumer.ts|go|1|ls|",
      ]);
    });

    it("counts a re-export of a local module's process function at the re-export", () => {
      expect(consumer('export { execFile } from "./proc";')).toEqual([
        "apps/api/src/consumer.ts|export|1|./proc|",
      ]);
    });

    it("leaves a wrapping function to the call inside its own module", () => {
      expect(consumer('import { convert } from "./wrapper";', "convert();")).toEqual([]);
      expect(processCallSitesIn("apps/api/src/wrapper.ts", modules["./wrapper"] ?? "")).toEqual([
        "apps/api/src/wrapper.ts|execa|1|osmium|",
      ]);
    });
  });

  it.each([
    ["util.promisify", 'import util from "node:util";', "const run = util.promisify(execFile);"],
    [
      "a renamed promisify",
      'import { promisify as toPromise } from "node:util";',
      "const run = toPromise(execFile);",
    ],
  ])("counts a process function promisified through %s", (_form, importLine, declaration) => {
    expect(
      promisified('import { execFile } from "node:child_process";', importLine, declaration),
    ).toEqual(["apps/api/src/example.ts|run|1|ls|"]);
  });

  it("counts a promisified process function that no binding names", () => {
    expect(
      processCallSitesIn(
        "apps/api/src/example.ts",
        [
          'import { promisify } from "node:util";',
          'import { execFile } from "node:child_process";',
          'await promisify(execFile)("ls");',
        ].join("\n"),
      ),
    ).toEqual(["apps/api/src/example.ts|promisify|1|execFile|"]);
  });

  it.each([
    [
      "a namespace import",
      'import * as cp from "node:child_process";',
      'cp.exec("ls");',
      "cp.exec",
    ],
    ["a default import", 'import cp from "child_process";', 'cp.spawn("ls");', "cp.spawn"],
    ["an import = require", 'import cp = require("child_process");', 'cp.fork("ls");', "cp.fork"],
    [
      "a require() binding",
      "",
      'const cp = require("node:child_process");\ncp.execSync("ls");',
      "cp.execSync",
    ],
  ])("counts a direct call through %s of a process module", (_form, importLine, call, callee) => {
    expect(processCallSitesIn("apps/api/src/example.ts", `${importLine}\n${call}`)).toEqual([
      `apps/api/src/example.ts|${callee}|1|ls|`,
    ]);
  });

  it.each([
    ["zlib by a named import", 'import { gzip } from "node:zlib";', "promisify(gzip)"],
    [
      "zlib by a namespace import",
      'import * as zlib from "zlib";',
      "promisify(zlib.brotliCompress)",
    ],
    ["crypto by a named import", 'import { scrypt } from "node:crypto";', "promisify(scrypt)"],
    ["crypto by a default import", 'import crypto from "crypto";', "promisify(crypto.scrypt)"],
    ["fs by a named import", 'import { readFile } from "fs";', "promisify(readFile)"],
    ["fs by an import = require", 'import fs = require("node:fs");', "promisify(fs.stat)"],
    ["stream by a named import", 'import { pipeline } from "node:stream";', "promisify(pipeline)"],
  ])("does not count a promisified function of %s", (_form, importLine, promisifyCall) => {
    expect(promisified(importLine, `const run = ${promisifyCall};`)).toEqual([]);
  });

  it("maps the frozen typed-effect set exactly to its authenticated role and ops-agent owner", () => {
    const mapped = Object.values(inventory.typedEffectRoles).flat().sort();
    expect(mapped).toEqual([...OPS_OPERATION_KINDS].sort());
    expect(new Set(mapped).size).toBe(mapped.length);
    for (const role of ["api", "data-manager"] as const) {
      for (const kind of inventory.typedEffectRoles[role]) {
        expect(OPS_KIND_POLICIES[kind as keyof typeof OPS_KIND_POLICIES].role).toBe(role);
      }
    }
    for (const kind of inventory.trustedDataSourceKinds) expect(mapped).toContain(kind);
  });

  it("links every business effect and source union bidirectionally to exact typed kinds", () => {
    const businessKinds = inventory.businessEffects.flatMap((effect) => effect.typedKinds).sort();
    expect(businessKinds).toEqual([...OPS_OPERATION_KINDS].sort());
    expect(new Set(businessKinds).size).toBe(businessKinds.length);
    for (const effect of inventory.businessEffects) {
      expect(effect.id).toMatch(/^[a-z][a-z0-9.-]+$/);
      for (const callSiteId of effect.callSiteIds) {
        expect(
          inventory.callSites.some((entry) => entry.startsWith(`${callSiteId}|`)),
          `${effect.id}: ${callSiteId}`,
        ).toBe(true);
      }
      for (const semanticSource of effect.semanticSources) {
        expect(sourceSymbolExists(semanticSource), `${effect.id}: ${semanticSource}`).toBe(true);
      }
    }
    for (const [sourceId, expected] of Object.entries(inventory.sourceUnions)) {
      expect(readLiteralUnion(sourceId).sort()).toEqual([...expected].sort());
    }
  });

  it("compares the exact normalized authority mount set across every production manifest", () => {
    expect(discoverAuthorityMounts()).toEqual([...inventory.mounts].sort());
  });

  it("compares the exact normalized Docker provider set across production service configuration", () => {
    expect(discoverDockerProviders()).toEqual([...inventory.providers].sort());
  });
});
