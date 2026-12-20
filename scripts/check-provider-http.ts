/**
 * Provider HTTP path gate.
 *
 * Server-side integration code and the shared provider packages choose one of
 * three HTTP paths (see "Choosing the HTTP path" in
 * docs/docs/developer/integration-system.md). The analysis lives in the
 * extension CLI's policy library so that extension authors run the same rules;
 * it refuses raw `fetch`, `fetchJson` in a module that reads a credential, and
 * a coordinate that falls back to zero.
 *
 * Integration code is the server module graph: each integration's `index.ts`
 * and its `.ts` package exports, followed through relative imports. Browser
 * modules that call the app's own API are not part of it. Each exception names
 * the exact number of findings in one file and the reason they are acceptable.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  listModules,
  serverModuleGraph,
} from "../packages/extension-cli/src/policy/module-graph.ts";
import {
  checkProviderHttp,
  findProviderHttpFindings,
  PROVIDER_HTTP_ADVICE,
  type ProviderHttpExceptions,
  type ProviderHttpFinding,
} from "../packages/extension-cli/src/policy/provider-http.ts";

export type {
  ProviderHttpException,
  ProviderHttpExceptions,
  ProviderHttpFinding,
  ProviderHttpRule,
} from "../packages/extension-cli/src/policy/provider-http.ts";
export {
  checkProviderHttp,
  findProviderHttpFindings,
  readsCredential,
} from "../packages/extension-cli/src/policy/provider-http.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INTEGRATIONS = "integrations";
/** Shared provider packages scanned in full. */
const PACKAGE_ROOTS = [
  "packages/integration-framework/src",
  "packages/mobility-core/src",
  "packages/noaa-coops-data",
  "packages/ourairports-data",
  "packages/open-landmarks-client",
  "packages/entur-client/src",
  "packages/otp-client/src",
  "packages/provider-kit/src",
];
const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "__tests__",
  "__fixtures__",
  "testing",
  "scripts",
]);

export const EXCEPTIONS: ProviderHttpExceptions = {
  "raw-fetch": {
    "integrations/search-nlp/index.ts": {
      count: 1,
      reason:
        "Asks the local Ollama service to pull a model; the pull deliberately has no duration bound.",
    },
  },
  "credentialed-fetch-json": {},
  "null-island": {},
};

function exportedEntries(packageJson: string): string[] {
  const manifest = JSON.parse(readFileSync(packageJson, "utf8")) as { exports?: unknown };
  const entries: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") entries.push(value);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect(manifest.exports);
  return entries;
}

/** The server module graph of every integration. */
function integrationServerModules(): string[] {
  const entries: string[] = [];
  for (const entry of readdirSync(join(ROOT, INTEGRATIONS), { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name === "__tests__") continue;
    const directory = join(ROOT, INTEGRATIONS, entry.name);
    entries.push(join(directory, "index.ts"));
    const packageJson = join(directory, "package.json");
    if (existsSync(packageJson)) {
      entries.push(...exportedEntries(packageJson).map((path) => join(directory, path)));
    }
  }
  return serverModuleGraph(entries, SKIPPED_DIRECTORIES);
}

export const API_RAW_FETCH_EXCEPTIONS: ProviderHttpExceptions = {
  "raw-fetch": {
    "apps/api/src/privacy/errors.ts": {
      count: 1,
      reason: "Imports only `STATUS_CODES` from `node:http` for HTTP status text formatting.",
    },
    "apps/api/src/routes/contract-route.ts": {
      count: 1,
      reason: "Imports only `STATUS_CODES` from `node:http` for error response titles.",
    },
    "apps/api/src/routes/mapterhorn.ts": {
      count: 1,
      reason:
        "Fixed-origin terrain tile proxy to Mapterhorn with explicit timeout and status checks.",
    },
    "apps/api/src/routes/maptiler.ts": {
      count: 1,
      reason: "Fixed-origin MapTiler proxy with host allowlist and explicit abort signal.",
    },
    "apps/api/src/routes/status.ts": {
      count: 1,
      reason: "Fixed-origin connectivity probe (`https://api.github.com/zen`) with short timeout.",
    },
    "apps/api/src/routes/tiles.ts": {
      count: 3,
      reason:
        "Fixed-origin basemap/Thunderforest/local tile proxies with explicit timeout and origin validation.",
    },
    "apps/api/src/services/dawarich/managed-resolver.ts": {
      count: 1,
      reason: "Health probe against the deployment's resolved managed Dawarich service URL.",
    },
    "apps/api/src/services/elevation.service.ts": {
      count: 1,
      reason: "Operator-configured elevation service request with explicit abort timeout.",
    },
    "apps/api/src/services/osm-contributions/osm-client.ts": {
      count: 1,
      reason:
        "Fixed-origin OpenStreetMap OAuth API client with injected fetchImpl fallback and timeout.",
    },
    "apps/api/src/services/tileserver-datasets.ts": {
      count: 1,
      reason:
        "Internal tileserver dataset metadata fetch against the deployment's configured tileserver.",
    },
    "apps/api/src/services/tomtom-traffic.service.ts": {
      count: 1,
      reason: "Fixed-origin TomTom traffic flow tile request with configured API key.",
    },
    "apps/api/src/utils/email.ts": {
      count: 1,
      reason: "Fixed-origin EmailLabs transactional mail API request.",
    },
  },
  "credentialed-fetch-json": {},
  "null-island": {},
};

const API_SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "__tests__",
  "__fixtures__",
  "test",
  "scripts",
]);

function apiServerModules(): Map<string, string> {
  const modules = new Map<string, string>();
  for (const path of listModules(join(ROOT, "apps/api/src"), API_SKIPPED_DIRECTORIES)) {
    modules.set(relative(ROOT, path).split(sep).join("/"), readFileSync(path, "utf8"));
  }
  return modules;
}

/**
 * Checks `apps/api/src/**` strictly for the `raw-fetch` rule (structured by
 * `finding.rule`, before formatting messages) while enforcing exact exception
 * counts and rejecting obsolete or unscanned entries.
 */
export function checkApiRawFetch(
  modules: ReadonlyMap<string, string>,
  exceptions: ProviderHttpExceptions["raw-fetch"],
): string[] {
  const failures: string[] = [];
  const counts = new Map<string, ProviderHttpFinding[]>();
  for (const [path, text] of modules) {
    for (const finding of findProviderHttpFindings(text, path)) {
      if (finding.rule !== "raw-fetch") continue;
      counts.set(path, [...(counts.get(path) ?? []), finding]);
    }
  }
  for (const [path, findings] of counts) {
    const exception = exceptions[path];
    if (exception?.count === findings.length) continue;
    const where = findings.map((f) => `  ${path}:${f.line}  ${f.text}`).join("\n");
    failures.push(
      exception
        ? `${path} holds ${findings.length} raw-fetch findings; its exception allows ${exception.count}. Update the exception only if every finding still matches its reason.\n${where}`
        : `${path} ${PROVIDER_HTTP_ADVICE["raw-fetch"]}\n${where}`,
    );
  }
  for (const path of Object.keys(exceptions)) {
    if (!modules.has(path)) {
      failures.push(`${path} is listed as a raw-fetch exception but is not scanned.`);
    } else if (!counts.has(path)) {
      failures.push(`${path} has no raw-fetch findings any more; remove its exception.`);
    }
  }
  return failures;
}

function main(): void {
  const paths = [
    ...integrationServerModules(),
    ...PACKAGE_ROOTS.flatMap((root) => listModules(join(ROOT, root), SKIPPED_DIRECTORIES)),
  ];
  const modules = new Map<string, string>();
  for (const path of paths) {
    modules.set(relative(ROOT, path).split(sep).join("/"), readFileSync(path, "utf8"));
  }
  const providerFailures = checkProviderHttp(modules, EXCEPTIONS);
  const apiModules = apiServerModules();
  const apiFailures = checkApiRawFetch(apiModules, API_RAW_FETCH_EXCEPTIONS["raw-fetch"]);
  const failures = [...providerFailures, ...apiFailures];
  if (failures.length > 0) {
    console.error("Provider HTTP check failed:");
    for (const failure of failures) console.error(`- ${failure}`);
    console.error(
      "Fix: Use ctx.http (or an injected HttpClient) for credentialed, quota-bound, or binary/tile requests, fetchJson for public fixed-host JSON, or safeFetch* for data/config URLs (see docs/docs/developer/integration-system.md). Only add a scoped exception in scripts/check-provider-http.ts when a host-level transport truly requires it.",
    );
    process.exitCode = 1;
    return;
  }
  const listed =
    Object.values(EXCEPTIONS).reduce((total, entries) => total + Object.keys(entries).length, 0) +
    Object.values(API_RAW_FETCH_EXCEPTIONS).reduce(
      (total, entries) => total + Object.keys(entries).length,
      0,
    );
  console.log(
    `Provider HTTP check passed: ${modules.size + apiModules.size} modules, ${listed} listed exceptions.`,
  );
}

const entrypoint = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (entrypoint === fileURLToPath(import.meta.url)) main();
