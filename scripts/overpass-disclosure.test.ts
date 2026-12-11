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
const PUBLIC_SOURCES = ["overpass", "overpass-kumi"] as const;
/** Core API routes that query Overpass, by the integration owning the feature (spec D9). */
const CORE_ROUTE_OWNERS: Record<string, string> = {
  "apps/api/src/services/neighborhoods/index.ts": "geocoding",
  "apps/api/src/services/winter-sports/overpass.ts": "overlay-winter-sports",
};
/** Self-hosted only (`localOnly`): it never reaches a public instance. */
const LOCAL_ONLY = new Set(["overlay-nautical"]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** Whether a file imports the shared Overpass client from `@openmapx/core`. */
function importsOverpassClient(path: string): boolean {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
  return source.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      return false;
    }
    if (!/^@openmapx\/core(\/places(\/overpass)?)?$/.test(statement.moduleSpecifier.text)) {
      return false;
    }
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) return true;
    return (
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some((element) =>
        ["overpassQuery", "overpassQuerySafe"].includes(
          (element.propertyName ?? element.name).text,
        ),
      )
    );
  });
}

interface Manifest {
  requires?: Array<{ capability?: string }>;
  dataSources?: Array<{ sourceId: string }>;
}

function manifestOf(integration: string): Manifest {
  return JSON.parse(readFileSync(join(INTEGRATIONS, integration, "manifest.json"), "utf8"));
}

/** Integrations that must declare the public sources, with why. */
function publicOverpassUsers(): Map<string, string> {
  const users = new Map<string, string>();
  for (const entry of readdirSync(INTEGRATIONS, { withFileTypes: true })) {
    const dir = join(INTEGRATIONS, entry.name);
    if (!entry.isDirectory() || !existsSync(join(dir, "manifest.json"))) continue;
    if (manifestOf(entry.name).requires?.some((r) => r.capability === "osm-query")) {
      users.set(entry.name, "requires osm-query");
    } else if (sourceFiles(dir).some(importsOverpassClient)) {
      users.set(entry.name, "imports the Overpass client");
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
});

it("every integration that queries Overpass requires osm-query, so the dependency view lists it", () => {
  const missing = readdirSync(INTEGRATIONS, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && existsSync(join(INTEGRATIONS, entry.name, "manifest.json")),
    )
    .filter((entry) => sourceFiles(join(INTEGRATIONS, entry.name)).some(importsOverpassClient))
    .filter((entry) => !manifestOf(entry.name).requires?.some((r) => r.capability === "osm-query"))
    .map((entry) => entry.name);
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
    .filter(importsOverpassClient)
    .map((path) => relative(REPO, path))
    .sort();
  expect(callers).toEqual(Object.keys(CORE_ROUTE_OWNERS).sort());
});

it("keeps the self-hosted-only integration off the public leg", () => {
  for (const integration of LOCAL_ONLY) {
    const callers = sourceFiles(join(INTEGRATIONS, integration)).filter(importsOverpassClient);
    expect(callers.length).toBeGreaterThan(0);
    for (const path of callers) {
      expect(readFileSync(path, "utf8")).toMatch(/localOnly:\s*true/);
    }
  }
});
