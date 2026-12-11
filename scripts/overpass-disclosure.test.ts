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

/**
 * Whether a module uses `@openmapx/core` code that reaches the Overpass
 * client: a named import or re-export of such a name, a namespace import or
 * `export *` of a core module that exposes one, or a dynamic `import()` of
 * core in a module that names one.
 */
function usesOverpassClient(source: ts.SourceFile, reaching: ReadonlySet<string>): boolean {
  const fromCore = (specifier: ts.Expression | undefined): specifier is ts.StringLiteral =>
    specifier !== undefined && ts.isStringLiteral(specifier) && CORE_MODULE.test(specifier.text);
  const named = (elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>): boolean =>
    elements.some((element) => reaching.has((element.propertyName ?? element.name).text));

  let uses = false;
  const visit = (node: ts.Node): void => {
    if (uses) return;
    if (ts.isImportDeclaration(node) && fromCore(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        uses = coreModuleExposesClient(node.moduleSpecifier.text);
      } else if (bindings && named(bindings.elements)) uses = true;
    } else if (ts.isExportDeclaration(node) && fromCore(node.moduleSpecifier)) {
      const clause = node.exportClause;
      if (!clause || ts.isNamespaceExport(clause)) {
        uses = coreModuleExposesClient(node.moduleSpecifier.text);
      } else if (named(clause.elements)) uses = true;
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      fromCore(node.arguments[0])
    ) {
      // What the module is used for is not followed: any reaching name in the file counts.
      if ([...identifiersIn(source)].some((name) => reaching.has(name))) uses = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return uses;
}

function fileUsesOverpassClient(path: string): boolean {
  return usesOverpassClient(parseFile(path), CORE_REACHING);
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

/**
 * Follow named helpers across integration packages. A module-level dependency
 * alone is too coarse: photos imports Nominatim helpers from the same file
 * as lookupByOsmFilters. Scope names to their integration so, for example,
 * one integration's setup does not implicate every other setup.
 */
function integrationCallers(): Set<string> {
  const ids = integrationIds();
  const users = new Set<string>();
  const reaching = new Set<string>();
  const refs = new Map<string, Set<string>>();
  const link = (name: string, target: string) => {
    const edges = refs.get(name) ?? new Set<string>();
    edges.add(target);
    refs.set(name, edges);
  };
  for (const id of ids) {
    for (const path of sourceFiles(join(INTEGRATIONS, id))) {
      const source = parseFile(path);
      if (usesOverpassClient(source, CORE_REACHING)) users.add(id);
      for (const [name, body] of topLevelDeclarations(source)) {
        for (const ref of identifiersIn(body)) link(`${id}:${name}`, `${id}:${ref}`);
      }
      for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
        const spec = statement.moduleSpecifier;
        if (!spec || !ts.isStringLiteral(spec)) continue;
        const bindings = ts.isImportDeclaration(statement)
          ? statement.importClause?.namedBindings
          : statement.exportClause;
        const target = spec.text.startsWith(".")
          ? relative(INTEGRATIONS, resolve(path, "..", spec.text)).split("/")[0]
          : /^@openmapx\/integration-([^/]+)/.exec(spec.text)?.[1];
        const fromCore = CORE_MODULE.test(spec.text);
        if (!fromCore && (!target || !ids.includes(target))) continue;
        if (!bindings || ts.isNamespaceImport(bindings) || ts.isNamespaceExport(bindings)) {
          if (fromCore && coreModuleExposesClient(spec.text))
            reaching.add(`${id}:${bindings?.name.text ?? "*"}`);
          else if (target && target !== id)
            link(`${id}:${bindings?.name.text ?? "*"}`, `${target}:*`);
          continue;
        }
        for (const item of bindings.elements) {
          if (item.isTypeOnly) continue;
          const name = (item.propertyName ?? item.name).text;
          const local = `${id}:${item.name.text}`;
          if (fromCore) {
            if (CORE_REACHING.has(name)) reaching.add(local);
          } else link(local, `${target}:${name}`);
        }
      }
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const name of reaching) reaching.add(`${name.split(":")[0]}:*`);
    for (const [name, targets] of refs) {
      if (!reaching.has(name) && [...targets].some((target) => reaching.has(target))) {
        reaching.add(name);
        changed = true;
      }
    }
  }
  for (const id of ids) if (reaching.has(`${id}:*`)) users.add(id);
  return users;
}
const INTEGRATION_CALLERS = integrationCallers();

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
    if (!CORE_MODULE.test(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || ts.isNamespaceImport(bindings)) {
      if (bindings) offenders.push(`line ${line(statement)}: namespace import of core`);
      continue;
    }
    for (const element of bindings.elements) {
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
              ? "Used only when no self-hosted OSM query engine is enabled"
              : "Wird nur verwendet, wenn keine selbst gehostete OSM-Abfrage-Engine aktiviert ist",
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
