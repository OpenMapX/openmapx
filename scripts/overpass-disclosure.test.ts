import { globSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";
import { stripComments } from "./check-data-flows.ts";

const REPO = resolve(import.meta.dirname, "..");
const PUBLIC_SOURCES = ["overpass", "overpass-kumi"];

// One entry per public caller. The place resolver imports lookupByOsmFilters,
// which in turn calls overpassQuery. Address-only resolvers skip that lookup.
const INTEGRATIONS = {
  "bike-sharing": "index.ts",
  "car-sharing": "index.ts",
  "data-source": "resolver.ts",
  "ev-charging": "index.ts",
  fuel: "index.ts",
  geocoding: "place-lookup.ts",
  "overlay-hiking": "overpass-geometry.ts",
  parking: "index.ts",
  "poi-overpass": "index.ts",
  routing: "index.ts",
  transit: "routes/stops.ts",
  "transit-overpass": "provider.ts",
};

// These core routes appear on /privacy under the integration that owns them.
const CORE_ROUTE_OWNERS = {
  "apps/api/src/services/neighborhoods/index.ts": "geocoding",
  "apps/api/src/services/winter-sports/overpass.ts": "overlay-winter-sports",
};
const LOCAL_ONLY = "overlay-nautical";

const QUERY_IMPORTS = new Set([
  "overpassQuery",
  "overpassQuerySafe",
  "overpassPoiSearch",
  "searchByCategory",
  "searchByCategoryWithAttributes",
  "searchByFilter",
  "searchByOsmTags",
  "searchByText",
  "lookupByOsmFilters",
  "createDataSourceResolver",
]);

function read(path: string): string {
  return readFileSync(join(REPO, path), "utf8");
}

// Check direct imports, including renamed bindings. Keep the inventory above
// explicit when introducing a helper that can send a query on a caller's behalf.
function importsQuery(path: string): boolean {
  const source = stripComments(read(path));
  // A namespace import from the client surface can access any query helper.
  if (
    /\bimport\s*\*\s*as\s+\w+\s+from\s*["']@openmapx\/core(?:\/places(?:\/overpass)?)?["']/.test(
      source,
    )
  )
    return true;
  const imports = source.matchAll(/\b(?:import|export)\s*\{([^{}]*)\}\s*from\s*["'][^"']+["']/g);
  for (const [, bindings] of imports) {
    for (const binding of bindings?.split(",") ?? []) {
      const [name] = binding.trim().split(/\s+/);
      if (name && QUERY_IMPORTS.has(name)) return true;
    }
  }
  return false;
}

it("lists every integration and core route module importing a query helper", () => {
  const callers = globSync("{integrations,apps/api/src}/**/*.{ts,tsx}", {
    cwd: REPO,
    exclude: ["**/node_modules/**", "**/dist/**", "**/__tests__/**", "**/*.{test,spec}.*"],
  }).filter(importsQuery);
  expect(callers.sort()).toEqual(
    [
      ...Object.entries(INTEGRATIONS).map(([id, path]) => `integrations/${id}/${path}`),
      ...Object.keys(CORE_ROUTE_OWNERS),
      `integrations/${LOCAL_ONLY}/index.ts`,
    ].sort(),
  );
});

it("keeps nautical on local engines only", () => {
  expect(read(`integrations/${LOCAL_ONLY}/index.ts`)).toMatch(
    /overpassQuery\(query,\s*\{\s*localOnly:\s*true(?:,\s*area:\s*\[[^\]]*\])?\s*\}\)/,
  );
});

interface Manifest {
  requires?: Array<{ capability?: string; optional?: boolean }>;
  dataSources?: Array<{ sourceId: string; endUserExposure?: string }>;
}
function manifest(id: string): Manifest {
  return JSON.parse(read(`integrations/${id}/manifest.json`));
}

const publicUsers = new Set([...Object.keys(INTEGRATIONS), ...Object.values(CORE_ROUTE_OWNERS)]);

it("accounts for every integration declaring the ordered OSM query capability", () => {
  const users = globSync("integrations/*/manifest.json", { cwd: REPO })
    .map((path) => basename(dirname(path)))
    .filter((id) => manifest(id).requires?.some((req) => req.capability === "osm-query"));
  expect(users.sort()).toEqual([...publicUsers, LOCAL_ONLY].sort());
  for (const id of users) {
    expect(manifest(id).requires, id).toContainEqual(
      expect.objectContaining({ capability: "osm-query", optional: true }),
    );
  }
});

// check-legal-tables validates the rendered privacy and licensing cells. Here
// check the source IDs and the conditional wording specific to these two hosts.
const disclosure = {
  en: {
    condition:
      "Used when the operator allows the public Overpass API (the default) and no self-hosted OSM query engine is enabled, covers the whole queried area or can answer.",
    mirror:
      /OpenMapX may switch to Kumi Systems.*operator can also configure this service directly/,
  },
  de: {
    condition:
      "Wird verwendet, wenn der Betreiber die öffentliche Overpass-API erlaubt (Standardeinstellung) und keine selbst gehostete OSM-Abfrage-Engine aktiviert ist, das ganze abgefragte Gebiet abdeckt oder antworten kann.",
    mirror:
      /kann OpenMapX auf Kumi Systems ausweichen.*Betreiber kann diesen Dienst auch direkt konfigurieren/,
  },
};

it("discloses both public services for each feature in English and German", () => {
  for (const id of publicUsers) {
    const { dataSources } = manifest(id);
    for (const sourceId of PUBLIC_SOURCES) {
      expect(dataSources, id).toContainEqual(
        expect.objectContaining({ sourceId, endUserExposure: "server-only" }),
      );
    }
    for (const [locale, wording] of Object.entries(disclosure)) {
      const strings = JSON.parse(read(`integrations/${id}/strings/${locale}.json`));
      for (const sourceId of PUBLIC_SOURCES) {
        const entry = strings.dataSources?.[sourceId];
        const label = `${id}/${locale}/${sourceId}`;
        expect(entry, label).toMatchObject({
          purpose: expect.stringContaining(wording.condition),
          dataSent: expect.stringMatching(/\S/),
          dataReceived: expect.stringMatching(/\S/),
        });
        if (sourceId === "overpass-kumi") expect(entry.purpose, label).toMatch(wording.mirror);
      }
    }
  }
});
