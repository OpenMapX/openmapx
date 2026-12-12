import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

/**
 * Every feature that can send a query to public Overpass (with no self-hosted
 * engine, or through the opt-in public fallback) must declare both public
 * instances, so `/privacy` lists them whenever the feature is enabled.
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
  return ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function parseFile(path: string): ts.SourceFile {
  return parse(path, readFileSync(path, "utf8"));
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

/** The top-level functions, classes and initialised constants a module declares, with their bodies. */
function topLevelDeclarations(source: ts.SourceFile): Array<[string, ts.Node]> {
  return source.statements.flatMap((statement): Array<[string, ts.Node]> => {
    if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name
    ) {
      return [[statement.name.text, statement]];
    }
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.flatMap(
        (declaration): Array<[string, ts.Node]> =>
          ts.isIdentifier(declaration.name) && declaration.initializer
            ? [[declaration.name.text, declaration.initializer]]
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
function reachingNames(sources: readonly ts.SourceFile[]): Set<string> {
  const references = new Map<string, Set<string>>();
  for (const source of sources) {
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

const CORE_REACHING = reachingNames(sourceFiles(CORE_SRC).map(parseFile));

const CORE_EXPORTS = JSON.parse(readFileSync(join(REPO, "packages/core/package.json"), "utf8"))
  .exports as Record<string, string | { default?: string }>;

/** The source file a relative module specifier in core names, if any. */
function resolveCoreFile(from: string, specifier: string): string | null {
  const base = resolve(from, "..", specifier.replace(/\.js$/, ""));
  return (
    [`${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find((path) => existsSync(path)) ?? null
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
function coreModuleExposesClient(specifier: string): boolean {
  const entry = CORE_EXPORTS[`.${specifier.slice("@openmapx/core".length)}`];
  const target = typeof entry === "string" ? entry : entry?.default;
  return target ? coreFileExposesClient(join(REPO, "packages/core", target)) : true;
}

type ModuleExports = ReadonlyMap<string, ReadonlySet<string>>;
const EMPTY: ReadonlySet<string> = new Set();

/** Match TS source paths, including JS specifiers, package subpaths and tsconfig's @integrations/*. */
function integrationExports(
  from: string,
  specifier: string,
  modules: ModuleExports,
): ReadonlySet<string> {
  const alias = /^(?:@integrations\/|@openmapx\/integration-)(.+)$/.exec(specifier)?.[1];
  if (!alias && !specifier.startsWith(".")) return EMPTY;
  const base = (alias ? resolve(INTEGRATIONS, alias) : resolve(from, "..", specifier)).replace(
    /\.js$/,
    "",
  );
  return (
    modules.get(base) ??
    modules.get(`${base}.ts`) ??
    modules.get(`${base}.tsx`) ??
    modules.get(join(base, "index.ts")) ??
    modules.get(join(base, "index.tsx")) ??
    EMPTY
  );
}

/** Keep a named namespace local when all its uses select unrelated exports. */
function namespaceReachesClient(binding: ts.Identifier, names: ReadonlySet<string>): boolean {
  const visit = (node: ts.Node): boolean | undefined => {
    if (ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node) && node !== binding && node.text === binding.text) {
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node)
        return names.has(parent.name.text) || undefined;
      if (ts.isElementAccessExpression(parent) && ts.isStringLiteralLike(parent.argumentExpression))
        return names.has(parent.argumentExpression.text) || undefined;
      return true;
    }
    return ts.forEachChild(node, visit);
  };
  return visit(binding.getSourceFile()) === true;
}

/** Narrow a literal import to a direct property or destructured bindings when possible. */
function dynamicBindings(node: ts.CallExpression, names: ReadonlySet<string>): string[] {
  let parent = node.parent;
  let awaited = false;
  while (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent)) {
    if (ts.isAwaitExpression(parent)) awaited = true;
    parent = parent.parent;
  }
  // import(...).then(...) reads the promise, not a module export called "then".
  if (awaited && ts.isPropertyAccessExpression(parent))
    return names.has(parent.name.text) ? [parent.name.text] : [];
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
    return namespaceReachesClient(parent.name, names) ? [parent.name.text] : [];
  if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) {
    return parent.name.elements.flatMap((element) => {
      const key = element.propertyName ?? element.name;
      if (element.dotDotDotToken || ts.isComputedPropertyName(key)) return [element.name.getText()];
      return (ts.isIdentifier(key) || ts.isStringLiteral(key)) && names.has(key.text)
        ? [element.name.getText()]
        : [];
    });
  }
  // An opaque namespace can expose any of the module's reaching exports.
  return ["*"];
}

/**
 * Trace runtime bindings within one module. Only exported names propagate
 * to its consumers: a Nominatim helper can share a file with an OSM lookup.
 */
function moduleUsage(source: ts.SourceFile, reaching: ReadonlySet<string>, modules: ModuleExports) {
  const local = new Set<string>();
  const exported = new Set<string>();
  const namesFrom = (specifier: string, namespace = false) => {
    if (!CORE_MODULE.test(specifier))
      return integrationExports(source.fileName, specifier, modules);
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
      if (clause.name && names.has("default")) local.add(clause.name.text);
      if (bindings && ts.isNamespaceImport(bindings)) {
        if (names.size) local.add(bindings.name.text);
      } else {
        for (const item of bindings?.elements ?? []) {
          if (!item.isTypeOnly && names.has((item.propertyName ?? item.name).text))
            local.add(item.name.text);
        }
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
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
    }
  }

  const declarations = topLevelDeclarations(source);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const specifier = node.arguments[0];
      if (!specifier || !ts.isStringLiteralLike(specifier)) return;
      const names = namesFrom(specifier.text, true);
      if (!names.size) return;
      const bindings = dynamicBindings(node, names);
      if (!bindings.length) return;
      const enclosing = declarations.find(
        ([, body]) => body.pos <= node.pos && body.end >= node.end,
      );
      if (enclosing) local.add(enclosing[0]);
      else for (const name of bindings) local.add(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  if (local.size) {
    const references = declarations.map(([name, body]) => [name, identifiersIn(body)] as const);
    let previous: number;
    do {
      previous = local.size;
      for (const [name, refs] of references) {
        if ([...refs].some((ref) => local.has(ref))) local.add(name);
      }
    } while (local.size > previous);
    for (const [name, body] of declarations) {
      if (!local.has(name)) continue;
      const declaration = ts.isVariableDeclaration(body.parent) ? body.parent : body;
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
        ts.isExportAssignment(statement) &&
        [...identifiersIn(statement.expression)].some((ref) => local.has(ref))
      )
        exported.add("default");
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
  return { uses: local.size > 0 || exported.size > 0, exported };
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

/** Propagate named exports across barrels and cycles until no module gains another name. */
function integrationCallers(sources: readonly ts.SourceFile[]) {
  const users = new Set<string>();
  const modules = new Map<string, ReadonlySet<string>>();
  let changed: boolean;
  do {
    changed = false;
    for (const source of sources) {
      const { uses, exported } = moduleUsage(source, CORE_REACHING, modules);
      if (uses) users.add(relative(INTEGRATIONS, source.fileName).split("/")[0] ?? "");
      if (exported.size > (modules.get(source.fileName)?.size ?? 0)) {
        modules.set(source.fileName, exported);
        changed = true;
      }
    }
  } while (changed);
  return { users, modules };
}
const { users: INTEGRATION_CALLERS, modules: INTEGRATION_EXPORTS } = integrationCallers(
  integrationIds().flatMap((id) => sourceFiles(join(INTEGRATIONS, id)).map(parseFile)),
);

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
function callsWithoutLocalOnly(source: ts.SourceFile, reaching: ReadonlySet<string>): string[] {
  const optionsIndex: Record<string, number> = { overpassQuery: 1, overpassQuerySafe: 2 };
  /** Local name → the client entry point it stands for. */
  const aliases = new Map<string, string>();
  const offenders: string[] = [];
  const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    if (statement.importClause?.isTypeOnly || !CORE_MODULE.test(statement.moduleSpecifier.text))
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || ts.isNamespaceImport(bindings)) {
      if (bindings) offenders.push(`line ${line(statement)}: namespace import of core`);
      continue;
    }
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const imported = (element.propertyName ?? element.name).text;
      if (imported in optionsIndex) aliases.set(element.name.text, imported);
      else if (reaching.has(imported)) {
        offenders.push(`line ${line(element)}: ${imported} cannot pass localOnly`);
      }
    }
  }
  const passesLocalOnly = (options: ts.Expression | undefined): boolean =>
    options !== undefined &&
    ts.isObjectLiteralExpression(options) &&
    options.properties.some(
      (property) =>
        ts.isPropertyAssignment(property) &&
        (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
        property.name.text === "localOnly" &&
        property.initializer.kind === ts.SyntaxKind.TrueKeyword,
    );
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && aliases.has(node.text) && !ts.isImportSpecifier(node.parent)) {
      const entry = aliases.get(node.text) ?? "";
      const call = node.parent;
      if (!ts.isCallExpression(call) || call.expression !== node) {
        offenders.push(`line ${line(node)}: ${entry} used without a call`);
      } else if (!passesLocalOnly(call.arguments[optionsIndex[entry] ?? 1])) {
        offenders.push(`line ${line(node)}: ${entry} without localOnly: true`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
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
