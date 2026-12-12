import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

/**
 * Every feature that can reach public Overpass when the operator allows it
 * must declare both instances, so /privacy lists them whenever the feature is enabled.
 * This regression guard covers first-party import and call patterns. It cannot
 * sandbox deliberately obfuscated code.
 */
const REPO = resolve(import.meta.dirname, "..");
const INTEGRATIONS = join(REPO, "integrations");
const CORE_SRC = join(REPO, "packages/core/src");
const PUBLIC_SOURCES = ["overpass", "overpass-kumi"] as const;
/** Core API routes that query Overpass, by the integration owning the feature (spec D9). */
const CORE_ROUTE_OWNERS: Record<string, string> = {
  "apps/api/src/services/neighborhoods/index.ts": "geocoding",
  "apps/api/src/services/winter-sports/overpass.ts": "overlay-winter-sports",
};
/** Self-hosted only (`localOnly`): it never reaches a public instance. */
const LOCAL_ONLY = new Set(["overlay-nautical"]);
/** The shared client's entry points; every helper that reaches one queries Overpass too. */
const CLIENT_ENTRY_POINTS = ["overpassQuery", "overpassQuerySafe"] as const;
const CORE_MODULE = /^@openmapx\/core(\/.*)?$/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

function parse(fileName: string, text: string): ts.SourceFile {
  const source = ts.createSourceFile(
    fileName,
    text,
    { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone },
    // The core reachability pass only walks down the tree.
    !fileName.startsWith(`${CORE_SRC}/`),
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  // createSourceFile recovers from syntax errors. Never certify a partial AST.
  const [diagnostic] = (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] })
    .parseDiagnostics;
  if (diagnostic) {
    const { line, character } = source.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
    throw new Error(
      `${fileName}:${line + 1}:${character + 1}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`,
    );
  }
  return source;
}

// Most modules are scanned once. Bound the cache so a scan does not retain
// every syntax tree in core, the integrations and the API simultaneously.
const parsed = new Map<string, ts.SourceFile>();
function parseFile(path: string): ts.SourceFile {
  const cached = parsed.get(path);
  if (cached) return cached;
  const source = parse(path, readFileSync(path, "utf8"));
  if (parsed.size >= 64) parsed.delete(parsed.keys().next().value ?? "");
  parsed.set(path, source);
  return source;
}

/** Every identifier and property name under `node`. */
function identifiersIn(node: ts.Node): Set<string> {
  const names = new Set<string>();
  const visit = (child: ts.Node): void => {
    if (
      ts.isTypeNode(child) ||
      (ts.isImportClause(child) && child.isTypeOnly) ||
      ((ts.isExportDeclaration(child) ||
        ts.isExportSpecifier(child) ||
        ts.isImportSpecifier(child)) &&
        child.isTypeOnly)
    )
      return;
    if (ts.isIdentifier(child) || ts.isPrivateIdentifier(child)) names.add(child.text);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return names;
}

function bindingNames(name: ts.BindingName): string[] {
  return ts.isIdentifier(name)
    ? [name.text]
    : name.elements.flatMap((element) =>
        ts.isBindingElement(element) ? bindingNames(element.name) : [],
      );
}

/** The top-level functions, classes and initialised constants a module declares, with their bodies. */
function topLevelDeclarations(source: ts.SourceFile): Array<[string, ts.Node]> {
  return source.statements.flatMap((statement): Array<[string, ts.Node]> => {
    if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
      return [[statement.name?.text ?? "default", statement]];
    }
    if (ts.isExportAssignment(statement)) return [["default", statement.expression]];
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.flatMap(
        (declaration): Array<[string, ts.Node]> =>
          declaration.initializer
            ? bindingNames(declaration.name).map((name) => [name, declaration])
            : [],
      );
    }
    return [];
  });
}

/**
 * The names of everything in `@openmapx/core` that reaches the shared client:
 * its entry points, and every top-level function, class or constant whose
 * body refers to one of them, transitively (`searchByCategory` →
 * `overpassPoiSearch` → `overpassQuery`). A name declared in several modules
 * counts if any of them reaches the client.
 */
function reachingNames(paths: readonly string[], read = parseFile): Set<string> {
  const references = new Map<string, Set<string>>();
  for (const path of paths) {
    const source = read(path);
    for (const statement of source.statements) {
      const bindings = ts.isImportDeclaration(statement)
        ? statement.importClause
        : ts.isExportDeclaration(statement)
          ? statement
          : undefined;
      if (!bindings || bindings.isTypeOnly) continue;
      const named = ts.isImportClause(bindings) ? bindings.namedBindings : bindings.exportClause;
      if (!named || !(ts.isNamedImports(named) || ts.isNamedExports(named))) continue;
      for (const item of named.elements) {
        if (item.isTypeOnly || !item.propertyName) continue;
        const refs = references.get(item.name.text) ?? new Set<string>();
        refs.add(item.propertyName.text);
        references.set(item.name.text, refs);
      }
    }
    for (const [name, body] of topLevelDeclarations(source)) {
      const known = references.get(name) ?? new Set<string>();
      for (const identifier of identifiersIn(body)) if (identifier !== name) known.add(identifier);
      references.set(name, known);
    }
  }
  const reaching = new Set<string>(CLIENT_ENTRY_POINTS);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, refs] of references) {
      if (!reaching.has(name) && [...refs].some((ref) => reaching.has(ref))) {
        reaching.add(name);
        grew = true;
      }
    }
  }
  return reaching;
}

const CORE_REACHING = reachingNames(sourceFiles(CORE_SRC));

const CORE_EXPORTS = JSON.parse(readFileSync(join(REPO, "packages/core/package.json"), "utf8"))
  .exports as Record<string, string | { default?: string }>;

/** The source file a relative module specifier in core names, if any. */
function resolveCoreFile(from: string, specifier: string): string | null {
  const base = resolve(from, "..", specifier.replace(/\.[jt]sx?$/, ""));
  return (
    [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")].find((path) =>
      existsSync(path),
    ) ?? null
  );
}

/**
 * Whether a core module names something that reaches the client, itself or
 * through its `export * from` re-exports.
 */
function coreFileExposesClient(path: string, seen = new Set<string>()): boolean {
  if (seen.has(path)) return false;
  seen.add(path);
  const source = parseFile(path);
  if ([...identifiersIn(source)].some((name) => CORE_REACHING.has(name))) return true;
  return source.statements.some((statement) => {
    if (
      !ts.isExportDeclaration(statement) ||
      statement.isTypeOnly ||
      statement.exportClause ||
      !statement.moduleSpecifier ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !statement.moduleSpecifier.text.startsWith(".")
    ) {
      return false;
    }
    const target = resolveCoreFile(path, statement.moduleSpecifier.text);
    return target !== null && coreFileExposesClient(target, seen);
  });
}

/**
 * Whether a whole `@openmapx/core` module (a namespace import or `export *`
 * of it) brings the client along. A subpath the package does not export
 * counts, to be safe.
 */
const moduleExposure = new Map<string, boolean>();
function coreModuleExposesClient(specifier: string): boolean {
  const cached = moduleExposure.get(specifier);
  if (cached !== undefined) return cached;
  const entry = CORE_EXPORTS[`.${specifier.slice("@openmapx/core".length)}`];
  const target = typeof entry === "string" ? entry : entry?.default;
  const exposed = target ? coreFileExposesClient(join(REPO, "packages/core", target)) : true;
  moduleExposure.set(specifier, exposed);
  return exposed;
}

type ModuleExports = ReadonlyMap<string, ReadonlySet<string>>;
const EMPTY: ReadonlySet<string> = new Set();

/** Match TS source paths, including JS specifiers, package subpaths and tsconfig's @integrations/*. */
function integrationExports(
  from: string,
  specifier: string,
  modules: ModuleExports,
  dependency?: (path: string) => void,
): ReadonlySet<string> {
  const alias = /^(?:@integrations\/|@openmapx\/integration-)(.+)$/.exec(specifier)?.[1];
  if (!alias && !specifier.startsWith(".")) return EMPTY;
  const base = (alias ? resolve(INTEGRATIONS, alias) : resolve(from, "..", specifier)).replace(
    /\.js$/,
    "",
  );
  for (const path of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ]) {
    const names = modules.get(path);
    if (names) {
      dependency?.(path);
      return names;
    }
  }
  return EMPTY;
}

function relativeCoreFile(from: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const target = resolve(from, "..", specifier);
  if (target !== CORE_SRC && !target.startsWith(`${CORE_SRC}/`)) return null;
  return resolveCoreFile(from, specifier);
}

/** A named binding, a direct property use, or an opaque reference to a reaching module. */
interface ClientUse {
  node: ts.Node;
  imported?: string;
  alias?: string;
}

function selectedProperty(node: ts.Node, names: ReadonlySet<string>): ClientUse[] {
  const imported = ts.isPropertyAccessExpression(node)
    ? node.name.text
    : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
      ? node.argumentExpression.text
      : undefined;
  if (!imported) return [{ node }];
  return names.has(imported) ? [{ node, imported }] : [];
}

function namespaceUses(binding: ts.Identifier, names: ReadonlySet<string>): ClientUse[] {
  const uses: ClientUse[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node) && node !== binding && node.text === binding.text) {
      const parent = node.parent;
      if (
        (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === node
      )
        uses.push(...selectedProperty(parent, names));
      else uses.push({ node });
    }
    ts.forEachChild(node, visit);
  };
  visit(binding.getSourceFile());
  return uses;
}

function dynamicBindings(node: ts.CallExpression, names: ReadonlySet<string>): ClientUse[] {
  let parent = node.parent;
  let awaited = false;
  while (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent)) {
    if (ts.isAwaitExpression(parent)) awaited = true;
    parent = parent.parent;
  }
  // An import promise can escape through .then, storage or a return value.
  // Its properties are not the module's exports.
  if (!awaited) return [{ node }];
  if (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent))
    return selectedProperty(parent, names);
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    // An exported namespace escapes even if this module never reads it.
    if (ts.getCombinedModifierFlags(parent) & ts.ModifierFlags.Export) return [{ node }];
    return namespaceUses(parent.name, names);
  }
  if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) {
    return parent.name.elements.flatMap((element): ClientUse[] => {
      const key = element.propertyName ?? element.name;
      if (
        element.dotDotDotToken ||
        !ts.isIdentifier(element.name) ||
        ts.isComputedPropertyName(key)
      )
        return [{ node: element }];
      return (ts.isIdentifier(key) || ts.isStringLiteral(key)) && names.has(key.text)
        ? [{ node: element.name, imported: key.text, alias: element.name.text }]
        : [];
    });
  }
  return [{ node }];
}

/**
 * Trace runtime bindings within one module. Only exported names propagate
 * to its consumers: a Nominatim helper can share a file with an OSM lookup.
 */
function moduleUsage(
  source: ts.SourceFile,
  reaching: ReadonlySet<string>,
  modules: ModuleExports,
  dependency?: (path: string) => void,
) {
  const uses: ClientUse[] = [];
  const unresolved: string[] = [];
  const record = (specifier: string, use: ClientUse) => {
    // A wrapper exported by another integration cannot promise to forward
    // the client's options, even if its binding has the same spelling.
    uses.push(
      CORE_MODULE.test(specifier) || relativeCoreFile(source.fileName, specifier)
        ? use
        : { node: use.node },
    );
  };
  const local = new Set<string>();
  const exported = new Set<string>();
  const namesFrom = (specifier: string, namespace = false) => {
    const file = relativeCoreFile(source.fileName, specifier);
    if (file) return namespace && !coreFileExposesClient(file) ? EMPTY : reaching;
    if (!CORE_MODULE.test(specifier))
      return integrationExports(source.fileName, specifier, modules, dependency);
    return namespace && !coreModuleExposesClient(specifier) ? EMPTY : reaching;
  };
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const clause = statement.importClause;
      if (!clause || clause.isTypeOnly) continue;
      const bindings = clause.namedBindings;
      const names = namesFrom(
        statement.moduleSpecifier.text,
        !!bindings && ts.isNamespaceImport(bindings),
      );
      const specifier = statement.moduleSpecifier.text;
      if (clause.name && names.has("default")) {
        local.add(clause.name.text);
        record(specifier, { node: clause.name });
      }
      if (bindings && ts.isNamespaceImport(bindings)) {
        if (names.size) {
          local.add(bindings.name.text);
          for (const use of namespaceUses(bindings.name, names)) record(specifier, use);
        }
      } else {
        for (const item of bindings?.elements ?? []) {
          const imported = (item.propertyName ?? item.name).text;
          if (!item.isTypeOnly && names.has(imported)) {
            local.add(item.name.text);
            record(specifier, { node: item.name, imported, alias: item.name.text });
          }
        }
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const before = exported.size;
      const clause = statement.exportClause;
      const names = namesFrom(
        statement.moduleSpecifier.text,
        !clause || ts.isNamespaceExport(clause),
      );
      if (!clause) {
        for (const name of names) if (name !== "default") exported.add(name);
      } else if (ts.isNamespaceExport(clause)) {
        if (names.size) exported.add(clause.name.text);
      } else {
        for (const item of clause.elements) {
          if (!item.isTypeOnly && names.has((item.propertyName ?? item.name).text))
            exported.add(item.name.text);
        }
      }
      if (exported.size > before) uses.push({ node: statement });
    }
  }

  // Only runtime calls and dynamic imports need declaration bodies.
  const dynamic = /\bimport\s*[(/]/.test(source.text);
  const declarations = local.size || dynamic ? topLevelDeclarations(source) : [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const specifier = node.arguments[0];
      if (!specifier || !ts.isStringLiteralLike(specifier)) {
        // An opaque runtime dependency cannot be certified, even if the
        // integration already lists both public services.
        if (source.fileName.startsWith(`${INTEGRATIONS}/`)) {
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          unresolved.push(`${relative(INTEGRATIONS, source.fileName)}:${line}`);
          uses.push({ node });
          local.add("*");
        }
        return;
      }
      const names = namesFrom(specifier.text, true);
      if (!names.size) return;
      const bindings = dynamicBindings(node, names);
      if (!bindings.length) return;
      const enclosing = declarations.filter(
        ([, body]) => body.pos <= node.pos && body.end >= node.end,
      );
      for (const [name] of enclosing) local.add(name);
      for (const binding of bindings) {
        record(specifier.text, binding);
        if (!enclosing.length) local.add(binding.alias ?? binding.imported ?? "*");
      }
    }
    ts.forEachChild(node, visit);
  };
  // Most files contain only static declarations. Include comments between
  // the import keyword and the opening parenthesis.
  if (dynamic) visit(source);

  if (local.size) {
    const references = declarations.map(([name, body]) => [name, identifiersIn(body)] as const);
    let previous: number;
    do {
      previous = local.size;
      for (const [name, refs] of references) {
        if ([...refs].some((ref) => local.has(ref))) local.add(name);
      }
    } while (local.size > previous);
    for (const [name, declaration] of declarations) {
      if (!local.has(name)) continue;
      if (ts.isExportAssignment(declaration.parent)) {
        exported.add("default");
        continue;
      }
      if (
        !ts.isVariableDeclaration(declaration) &&
        !ts.isFunctionDeclaration(declaration) &&
        !ts.isClassDeclaration(declaration)
      )
        continue;
      const flags = ts.getCombinedModifierFlags(declaration);
      if (flags & ts.ModifierFlags.Export)
        exported.add(flags & ts.ModifierFlags.Default ? "default" : name);
    }
    for (const statement of source.statements) {
      if (
        !ts.isExportDeclaration(statement) ||
        statement.isTypeOnly ||
        statement.moduleSpecifier ||
        !statement.exportClause ||
        !ts.isNamedExports(statement.exportClause)
      )
        continue;
      for (const item of statement.exportClause.elements) {
        if (!item.isTypeOnly && local.has((item.propertyName ?? item.name).text))
          exported.add(item.name.text);
      }
    }
  }
  return { uses: local.size > 0 || exported.size > 0, exported, bindings: uses, unresolved };
}

function usesOverpassClient(
  source: ts.SourceFile,
  reaching: ReadonlySet<string>,
  modules: ModuleExports = new Map(),
): boolean {
  return moduleUsage(source, reaching, modules).uses;
}

function fileUsesOverpassClient(path: string): boolean {
  return usesOverpassClient(parseFile(path), CORE_REACHING, INTEGRATION_EXPORTS);
}

interface Manifest {
  requires?: Array<{ capability?: string; optional?: boolean }>;
  dataSources?: Array<{ sourceId: string }>;
}

function manifestOf(integration: string): Manifest {
  return JSON.parse(readFileSync(join(INTEGRATIONS, integration, "manifest.json"), "utf8"));
}

function integrationIds(): string[] {
  return readdirSync(INTEGRATIONS, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && existsSync(join(INTEGRATIONS, entry.name, "manifest.json")),
    )
    .map((entry) => entry.name);
}

/** When an export changes, only its importers need another pass. */
function integrationCallers(sources: readonly (string | ts.SourceFile)[]) {
  const users = new Set<string>();
  const unresolved = new Set<string>();
  const modules = new Map<string, ReadonlySet<string>>();
  const importers = new Map<string, Set<string>>();
  const fixtures = new Map<string, ts.SourceFile>();
  for (const source of sources) {
    const path = typeof source === "string" ? source : source.fileName;
    if (typeof source !== "string") fixtures.set(path, source);
    modules.set(path, EMPTY);
  }
  const pending = new Set(modules.keys());
  for (const path of pending) {
    pending.delete(path);
    const source = fixtures.get(path) ?? parseFile(path);
    const {
      uses,
      exported,
      unresolved: opaque,
    } = moduleUsage(source, CORE_REACHING, modules, (target) => {
      const consumers = importers.get(target) ?? new Set<string>();
      consumers.add(path);
      importers.set(target, consumers);
    });
    for (const location of opaque) unresolved.add(location);
    if (uses) users.add(relative(INTEGRATIONS, path).split("/")[0] ?? "");
    if (exported.size <= (modules.get(path)?.size ?? 0)) continue;
    modules.set(path, exported);
    for (const consumer of importers.get(path) ?? []) pending.add(consumer);
  }
  return { users, modules, unresolved: [...unresolved] };
}
const {
  users: INTEGRATION_CALLERS,
  modules: INTEGRATION_EXPORTS,
  unresolved: UNRESOLVED_IMPORTS,
} = integrationCallers(integrationIds().flatMap((id) => sourceFiles(join(INTEGRATIONS, id))));

function queriesOverpass(integration: string): boolean {
  return INTEGRATION_CALLERS.has(integration);
}

const PLACE_LOOKUPS = [
  "data-source",
  "fuel",
  "parking",
  "ev-charging",
  "bike-sharing",
  "car-sharing",
];
it("traces the OSM place resolver through data-source and geocoding without counting unrelated lookups", () => {
  expect([...INTEGRATION_CALLERS]).toEqual(expect.arrayContaining(PLACE_LOOKUPS));
  expect(queriesOverpass("photos")).toBe(false);
  expect(queriesOverpass("webcam")).toBe(false);
});

/** Integrations that must declare the public sources, with why. */
function publicOverpassUsers(): Map<string, string> {
  const users = new Map<string, string>();
  for (const integration of integrationIds()) {
    if (manifestOf(integration).requires?.some((r) => r.capability === "osm-query")) {
      users.set(integration, "requires osm-query");
    } else if (queriesOverpass(integration)) {
      users.set(integration, "imports the Overpass client");
    }
  }
  for (const [file, owner] of Object.entries(CORE_ROUTE_OWNERS)) users.set(owner, `owns ${file}`);
  for (const integration of LOCAL_ONLY) users.delete(integration);
  return users;
}

function undeclared(users: Map<string, string>, manifest: (id: string) => Manifest): string[] {
  return [...users.keys()].flatMap((integration) =>
    PUBLIC_SOURCES.filter(
      (sourceId) => !manifest(integration).dataSources?.some((s) => s.sourceId === sourceId),
    ).map((sourceId) => `${integration} (${users.get(integration)}): ${sourceId}`),
  );
}

/**
 * Every `overpassQuery`/`overpassQuerySafe` use in `source` that is not a
 * call passing `localOnly: true` in its options, by line. A use other than a
 * call (passing the function on) counts too, and so does a core helper that
 * reaches the client without taking the option.
 */
function passesLocalOnly(options: ts.Expression | undefined): boolean {
  if (!options || !ts.isObjectLiteralExpression(options)) return false;
  // Object literals are last-write-wins. A later spread or computed key
  // could replace an earlier true, while an explicit final true wins.
  for (const property of [...options.properties].reverse()) {
    if (ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name)) return false;
    if (
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      property.name.text === "localOnly"
    )
      return (
        ts.isPropertyAssignment(property) && property.initializer.kind === ts.SyntaxKind.TrueKeyword
      );
  }
  return false;
}

function callsWithoutLocalOnly(
  source: ts.SourceFile,
  reaching: ReadonlySet<string>,
  modules: ModuleExports = INTEGRATION_EXPORTS,
): string[] {
  const { bindings } = moduleUsage(source, reaching, modules);
  const aliases = new Map<string, string>();
  const declarations = new Set<ts.Node>();
  const offenders: string[] = [];
  const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  function check(node: ts.Node, entry: string) {
    const call = node.parent;
    if (!ts.isCallExpression(call) || call.expression !== node)
      offenders.push(`line ${line(node)}: ${entry} used without a call`);
    else if (
      call.arguments.some(ts.isSpreadElement) ||
      !passesLocalOnly(call.arguments[entry === "overpassQuerySafe" ? 2 : 1])
    )
      offenders.push(`line ${line(node)}: ${entry} without localOnly: true`);
  }
  for (const { node, imported, alias } of bindings) {
    if (imported !== "overpassQuery" && imported !== "overpassQuerySafe") {
      offenders.push(
        `line ${line(node)}: ${imported ?? "indirect Overpass reference"} cannot pass localOnly`,
      );
    } else if (alias) {
      aliases.set(alias, imported);
      declarations.add(node);
    } else check(node, imported);
  }
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node) || ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node) && !declarations.has(node)) {
      const entry = aliases.get(node.text);
      if (entry) check(node, entry);
    }
    ts.forEachChild(node, visit);
  };
  if (aliases.size) visit(source);
  return offenders;
}

it("finds every core helper that reaches the Overpass client", () => {
  expect([...CORE_REACHING]).toEqual(
    expect.arrayContaining([
      ...CLIENT_ENTRY_POINTS,
      "overpassPoiSearch",
      "searchByCategory",
      "searchByCategoryWithAttributes",
      "searchByFilter",
      "searchByOsmTags",
      "searchByText",
    ]),
  );
  expect(CORE_REACHING.has("escapeOverpassLiteral")).toBe(false);
});

it("follows named core re-export aliases through barrels for disclosure and nautical checks", () => {
  const sources = [
    'export { lookup as queryOsm } from "./lookup";',
    'export { overpassQuery as lookup, type overpassQuery as ignored } from "./places";',
  ];
  const reaching = reachingNames(sources, (text) => parse("barrel.ts", text));
  const caller = parse("caller.ts", 'import { queryOsm } from "@openmapx/core"; queryOsm("q")');
  expect(usesOverpassClient(caller, reaching)).toBe(true);
  expect(callsWithoutLocalOnly(caller, reaching)).not.toEqual([]);
  expect(reaching.has("ignored")).toBe(false);
});

it.each([
  "export { requestOsm as queryOsm };",
  'export function queryOsm() { return requestOsm("q"); }',
])("traces renamed core imports through %s", (barrel) => {
  const source = `
    import { overpassQuery as requestOsm, type overpassQuery as ignored } from "./places";
    import type { overpassQuery as ignoredClause } from "./places";
    ${barrel}
  `;
  const reaching = reachingNames([source], (text) => parse("barrel.ts", text));
  const caller = parse("caller.ts", 'import { queryOsm } from "@openmapx/core"; queryOsm()');
  expect(usesOverpassClient(caller, reaching)).toBe(true);
  expect(callsWithoutLocalOnly(caller, reaching)).not.toEqual([]);
  expect(reaching.has("ignored")).toBe(false);
  expect(reaching.has("ignoredClause")).toBe(false);
});

it("discovers every way a module can use the client", () => {
  const sample = (text: string) => usesOverpassClient(parse("sample.ts", text), CORE_REACHING);
  expect(sample('import { searchByCategory } from "@openmapx/core";')).toBe(true);
  expect(sample('import { overpassQuery as q } from "@openmapx/core/places";')).toBe(true);
  expect(sample('import * as core from "@openmapx/core";')).toBe(true);
  expect(sample('export { searchByText } from "@openmapx/core";')).toBe(true);
  expect(sample('export * from "@openmapx/core";')).toBe(true);
  expect(sample('export * as core from "@openmapx/core";')).toBe(true);
  expect(
    sample(
      'export async function f() { const { searchByOsmTags } = await import("@openmapx/core"); }',
    ),
  ).toBe(true);
  expect(
    sample('const core = await import("@openmapx/core"); core.overpassQuerySafe("q", null);'),
  ).toBe(true);
  // Core code that does not reach the client, or another package, is no use.
  expect(sample('import * as dm from "@openmapx/core/data-manager-sdk";')).toBe(false);
  expect(sample('export * from "@openmapx/core/server-env";')).toBe(false);
  expect(sample('import { escapeOverpassLiteral } from "@openmapx/core";')).toBe(false);
  expect(sample('export { bboxCacheKey } from "@openmapx/core";')).toBe(false);
  expect(sample('const { bboxCacheKey } = await import("@openmapx/core");')).toBe(false);
  expect(sample('import { overpassQuery } from "./local-client";')).toBe(false);
});

it("every Overpass-using integration declares both public sources", () => {
  expect(UNRESOLVED_IMPORTS, "Use literal runtime imports so disclosure can be checked").toEqual(
    [],
  );
  const users = publicOverpassUsers();
  // The scan must keep finding the known users, or it proves nothing.
  expect([...users.keys()]).toEqual(
    expect.arrayContaining([
      "geocoding",
      "overlay-hiking",
      "overlay-winter-sports",
      "poi-overpass",
      "routing",
      "transit",
      "transit-overpass",
    ]),
  );
  expect(undeclared(users, manifestOf)).toEqual([]);
  for (const id of users.keys()) {
    for (const locale of ["en", "de"]) {
      const strings = JSON.parse(
        readFileSync(join(INTEGRATIONS, id, "strings", `${locale}.json`), "utf8"),
      );
      for (const source of PUBLIC_SOURCES) {
        if (source === "overpass-kumi") {
          expect
            .soft(strings.dataSources?.[source]?.purpose, `${id}/${locale}/${source}`)
            .toMatch(
              locale === "en"
                ? /OpenMapX may switch to Kumi Systems.*operator can also configure this service directly/
                : /kann OpenMapX auf Kumi Systems ausweichen.*Betreiber kann diesen Dienst auch direkt konfigurieren/,
            );
        }
        expect(strings.dataSources?.[source], `${id}/${locale}/${source}`).toMatchObject({
          purpose: expect.stringContaining(
            locale === "en"
              ? "Used when the operator allows the public Overpass API (the default) and no self-hosted OSM query engine is enabled or can answer."
              : "Wird verwendet, wenn der Betreiber die öffentliche Overpass-API erlaubt (Standardeinstellung) und keine selbst gehostete OSM-Abfrage-Engine aktiviert ist oder antworten kann.",
          ),
          dataSent: expect.stringMatching(/\S/),
          dataReceived: expect.stringMatching(/\S/),
        });
      }
    }
  }
});

it("every integration that queries Overpass, or owns a core route that does, requires osm-query", () => {
  const owners = new Set(Object.values(CORE_ROUTE_OWNERS));
  const users = integrationIds().filter(
    (integration) => owners.has(integration) || queriesOverpass(integration),
  );
  expect(users).toEqual(
    expect.arrayContaining([...owners, "poi-overpass", "routing", ...PLACE_LOOKUPS]),
  );
  const missing = users.filter(
    (integration) =>
      !manifestOf(integration).requires?.some(
        (r) => r.capability === "osm-query" && r.optional === true,
      ),
  );
  expect(missing).toEqual([]);
});

it("reports an Overpass user without the public sources", () => {
  const users = new Map([["routing", "imports the Overpass client"]]);
  expect(undeclared(users, () => ({ dataSources: [{ sourceId: "overpass" }] }))).toEqual([
    "routing (imports the Overpass client): overpass-kumi",
  ]);
});

it("knows the owner of every core API module that queries Overpass", () => {
  const callers = sourceFiles(join(REPO, "apps/api/src"))
    .filter(fileUsesOverpassClient)
    .map((path) => relative(REPO, path))
    .sort();
  expect(callers).toEqual(Object.keys(CORE_ROUTE_OWNERS).sort());
});

it("keeps the self-hosted-only integration off the public leg, call by call", () => {
  for (const integration of LOCAL_ONLY) {
    const callers = sourceFiles(join(INTEGRATIONS, integration)).filter(fileUsesOverpassClient);
    expect(callers.length).toBeGreaterThan(0);
    for (const path of callers) {
      expect(callsWithoutLocalOnly(parseFile(path), CORE_REACHING), relative(REPO, path)).toEqual(
        [],
      );
    }
  }
});

it("flags every self-hosted-only call that could reach a public instance", () => {
  const offenders = (text: string) =>
    callsWithoutLocalOnly(parse("sample.ts", text), CORE_REACHING);
  expect(
    offenders(`import { overpassQuery, overpassQuerySafe } from "@openmapx/core";
await overpassQuery(q, { localOnly: true });
await overpassQuerySafe(q, null, { localOnly: true });`),
  ).toEqual([]);
  expect(
    offenders(`import { overpassQuery as run, overpassQuerySafe } from "@openmapx/core";
await run(q, { localOnly: true });
await run(q);
await run(q, { localOnly: false });
await overpassQuerySafe(q, { localOnly: true });
const source = { overpass: run };
import { searchByCategory } from "@openmapx/core";`),
  ).toEqual([
    "line 7: searchByCategory cannot pass localOnly",
    "line 3: overpassQuery without localOnly: true",
    "line 4: overpassQuery without localOnly: true",
    "line 5: overpassQuerySafe without localOnly: true",
    "line 6: overpassQuery used without a call",
  ]);
});

it("traces literal imports, export-star barrels and repository aliases to the exporting module", () => {
  const modules = {
    "source/mixed.ts": `import { overpassQuery as ask } from "@openmapx/core";
      export function lookup() { return ask("query") }
      export function address() { return "local" }`,
    "source/safe.ts": "export function lookup() { return 1 }",
    "barrel/index.ts": 'export * from "../source/mixed.js";',
    "forward/index.ts": 'export { lookup as find } from "@openmapx/integration-barrel";',
    "static/index.ts": 'import { lookup as run } from "../barrel"; run();',
    "aliased/index.ts": 'import { lookup } from "@integrations/source/mixed";',
    "dynamic/index.ts":
      'export async function go() { const { lookup: run } = await import("../source/mixed.js"); return run(); }',
    "via-dynamic/index.ts": 'import { go } from "../dynamic";',
    "dynamic-alias/index.ts":
      'async function run() { return (await import("@integrations/forward")).find() }',
    "promise/index.ts":
      'export const run = () => import("@integrations/source/mixed").then(({lookup}) => lookup());',
    "unrelated/index.ts": 'import { address } from "../barrel";',
    "safe-dynamic/index.ts": 'const { address } = await import("@integrations/source/mixed");',
    "safe-namespace/index.ts":
      'const helpers = await import("@integrations/source/mixed"); helpers.address();',
    "same-name/index.ts": 'import { lookup } from "../source/safe";',
    "type-only/index.ts": 'import type { lookup } from "../source/mixed";',
    "type-export/index.ts": 'export type * from "../source/mixed";',
    "type-specifier/index.ts": 'export { type lookup, address } from "../source/mixed";',
  };
  const { users: callers, modules: exportedNames } = integrationCallers(
    Object.entries(modules)
      .reverse()
      .map(([name, text]) => parse(join(INTEGRATIONS, name), text)),
  );
  const apiUses = (text: string) =>
    usesOverpassClient(
      parse(join(REPO, "apps/api/src/sample.ts"), text),
      CORE_REACHING,
      exportedNames,
    );
  expect(apiUses('import { find } from "@integrations/forward";')).toBe(true);
  expect(apiUses('import { address } from "@integrations/source/mixed";')).toBe(false);
  expect([...callers].sort()).toEqual([
    "aliased",
    "barrel",
    "dynamic",
    "dynamic-alias",
    "forward",
    "promise",
    "source",
    "static",
    "via-dynamic",
  ]);
});

it.each([
  'import type { overpassQuery } from "@openmapx/core";',
  'import { type searchByCategory, bboxCacheKey } from "@openmapx/core";',
  'import type * as core from "@openmapx/core";',
  'export type { overpassQuery } from "@openmapx/core";',
  'export { type overpassQuerySafe, bboxCacheKey } from "@openmapx/core";',
  'export type * from "@openmapx/core";',
])("ignores erased core bindings in both scans: %s", (text) => {
  const source = parse(join(INTEGRATIONS, "sample/index.ts"), text);
  expect(usesOverpassClient(source, CORE_REACHING)).toBe(false);
  expect([...integrationCallers([source]).users]).toEqual([]);
  expect(callsWithoutLocalOnly(source, CORE_REACHING)).toEqual([]);
});

it("rejects malformed source with the path and one-based location", () => {
  expect(() => parse("broken/index.ts", "\nconst value = ;")).toThrow(/broken\/index\.ts:2:15/);
});

it("follows a stored import promise to its consumer", () => {
  const source = parse(
    "promise.ts",
    'const p = import("@openmapx/core"); p.then(c => c.overpassQuery("q"));',
  );
  expect(usesOverpassClient(source, CORE_REACHING)).toBe(true);
});

it("propagates anonymous default functions and checks their consumers for local-only use", () => {
  const caller = parse(
    join(INTEGRATIONS, "overlay-nautical/index.ts"),
    'import run from "../helper"; run("q", {localOnly:true});',
  );
  const helper = parse(
    join(INTEGRATIONS, "helper/index.ts"),
    'import {overpassQuery} from "@openmapx/core"; export default function () {return overpassQuery("q")}',
  );
  const { users, modules } = integrationCallers([caller, helper]);
  expect(users.has("overlay-nautical")).toBe(true);
  expect(callsWithoutLocalOnly(caller, CORE_REACHING, modules)).not.toEqual([]);
});

it.each([
  'import {overpassQuery as run} from "@openmapx/core"; run(...args,{localOnly:true});',
  'const {overpassQuery: run} = await import("@openmapx/core"); run(q);',
  '(await import("@openmapx/core")).overpassQuery(q);',
  'const p = import("@openmapx/core"); p.then(c => c.overpassQuery(q));',
  'import {overpassQuery as run} from "@openmapx/core"; run(q,{localOnly:true,...options});',
  'import {overpassQuerySafe as run} from "@openmapx/core"; run(q,null,{localOnly:true,[flag]:false});',
  'import {overpassQuery as run} from "@openmapx/core"; run(q,{localOnly:true,localOnly:false});',
])("rejects an unproven nautical call: %s", (text) => {
  expect(callsWithoutLocalOnly(parse("nautical.ts", text), CORE_REACHING)).not.toEqual([]);
});

it("accepts dynamic calls whose last effective option forces localOnly", () => {
  const source = parse(
    "nautical.ts",
    'const {overpassQuery: run} = await import("@openmapx/core"); run(q,{...options,localOnly:true}); (await import("@openmapx/core")).overpassQuerySafe(q,null,{localOnly:true});',
  );
  expect(callsWithoutLocalOnly(source, CORE_REACHING)).toEqual([]);
});

it("rejects unresolved runtime imports even for integrations that already disclose both hosts", () => {
  const text =
    'const moduleName = "@openmapx/core" as const; (await import(moduleName)).overpassQuery("q");';
  const source = parse(join(INTEGRATIONS, "geocoding/index.ts"), text);
  const nautical = parse(join(INTEGRATIONS, "overlay-nautical/index.ts"), text);
  expect.soft(integrationCallers([source]).unresolved).toEqual(["geocoding/index.ts:1"]);
  expect.soft(usesOverpassClient(nautical, CORE_REACHING)).toBe(true);
  expect(callsWithoutLocalOnly(nautical, CORE_REACHING)).not.toEqual([]);
});

it.each([
  'import { overpassQuery } from "../../packages/core/src"; overpassQuery("q");',
  '(await import("../../packages/core/src")).overpassQuery("q");',
  'import { overpassQuery } from "../../packages/core/src/places/overpass/client"; overpassQuery("q");',
  '(await import("../../packages/core/src/places/overpass/client.js")).overpassQuery("q");',
])("traces relative imports of the core client in both scans: %s", (text) => {
  const source = parse(join(INTEGRATIONS, "overlay-nautical/index.ts"), text);
  expect.soft(integrationCallers([source]).users.has("overlay-nautical")).toBe(true);
  expect(callsWithoutLocalOnly(source, CORE_REACHING)).not.toEqual([]);
});

it.each([
  [
    'import { overpassQuery as q } from "@openmapx/core"; export const { run } = { run: q };',
    "import { run }",
  ],
  ['export default () => import("@openmapx/core").then(c => c.overpassQuery("q"));', "import run"],
])("propagates a reaching export to nautical: %s", (text, binding) => {
  const helper = parse(join(INTEGRATIONS, "helper/index.ts"), text);
  const caller = parse(
    join(INTEGRATIONS, "overlay-nautical/index.ts"),
    `${binding} from "../helper"; run("q");`,
  );
  const { users, modules } = integrationCallers([caller, helper]);
  expect.soft(users.has("overlay-nautical")).toBe(true);
  expect(callsWithoutLocalOnly(caller, CORE_REACHING, modules)).not.toEqual([]);
});

it("propagates an exported awaited namespace even without a local use", () => {
  const helper = parse(
    join(INTEGRATIONS, "helper/index.ts"),
    'export const core = await import("@openmapx/core");',
  );
  const caller = parse(
    join(INTEGRATIONS, "overlay-nautical/index.ts"),
    'import { core } from "../helper"; core.overpassQuery("q");',
  );
  const { users, modules } = integrationCallers([caller, helper]);
  expect.soft(users.has("helper")).toBe(true);
  expect.soft(users.has("overlay-nautical")).toBe(true);
  expect(callsWithoutLocalOnly(caller, CORE_REACHING, modules)).not.toEqual([]);
});
