import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assert, describe, expect, it } from "vitest";

const sourceRoot = join(process.cwd(), "services/data-manager/src");

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "__tests__") return [];
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")
      ? [path]
      : [];
  });
}

function scannedEnvironmentNames(): Set<string> {
  const names = new Set<string>();
  const regexes = [
    /\benv\.([A-Z][A-Z0-9_]*)\b/g,
    /process\.env\s*\[\s*["'`]([A-Z][A-Z0-9_]+)["'`]\s*\]/g,
    /["'`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)["'`]/g,
  ];

  // Include shared readers of the daemon’s resource allow-lists and transit policy.
  const files = [
    ...sourceFiles(sourceRoot),
    join(process.cwd(), "packages/core/src/build-artifacts/configured-resource-authority.ts"),
    join(process.cwd(), "packages/transitous-core/src/constants.ts"),
    join(process.cwd(), "packages/transitous-core/src/operations-profile.ts"),
  ];
  for (const file of files) {
    const source = readFileSync(file, "utf-8");
    for (const regex of regexes) {
      for (const [, name] of source.matchAll(regex)) {
        assert.isDefined(name);
        names.add(name);
      }
    }
  }
  return names;
}

/** Screaming-snake literals in the source that are not environment variables. */
const NOT_ENV_LITERALS = new Set([
  "BUCKETS_PER_WEEK",
  "COEFFICIENT_COUNT",
  "ERR_ASSERTION",
  "UNKNOWN_TRAFFIC_SPEED_RAW",
  // Error codes the daemon replies with or stores, which are UPPER_SNAKE too.
  "CAPACITY",
  "CATALOG_NOT_CLONED",
  "CONFIGURATION_MAINTENANCE_BUSY",
  "COVERAGE_UNAVAILABLE",
  "DATA_ADMISSION_IN_PROGRESS",
  "DATA_EXECUTION_EXPIRED",
  "DATA_EXECUTION_NOT_FOUND",
  "DATA_RECEIVER_UNAVAILABLE",
  "DUPLICATE_IDEMPOTENCY_KEY",
  "EXPIRED",
  "GENERATION_FAILED",
  "GIT_FETCH_FAILED",
  "INVALID_PRINCIPAL",
  "INVALID_REQUEST",
  "IN_FLIGHT",
  "OPS_AGENT_UNAVAILABLE",
  "OUTSIDE_OPERATIONS_PROFILE",
  "PREFLIGHT_STALE",
  "PRINCIPAL_QUOTA",
  "SNAPSHOT_EXPIRED",
  "SOURCE_ACTION_NOT_ALLOWED",
  "SOURCE_UNAVAILABLE",
  "SUBMODULE_CACHE_UNAVAILABLE",
  "SUBMODULE_RESOLUTION_FAILED",
]);

/** Read at runtime but deliberately not declared in the manifest. */
const INTENTIONALLY_UNDECLARED = new Set([
  // Set by services/data-manager/Dockerfile. Declaring it here would overwrite
  // it with an empty string and disable the production hard-fail in src/auth.ts.
  "NODE_ENV",
  // Set by services/data-manager/Dockerfile to the read-only pre-installed
  // DuckDB extensions directory; only overridden for host-side development runs.
  "OVERTURE_DUCKDB_EXTENSION_DIR",
  // Compatibility-only path fallback; new deployments expose API_KEYS_PATH.
  "TRANSITOUS_API_KEYS_FILE",
  // Rendered by the platform from the installed providers of what
  // data-manager consumes; no operator value may stand in for it.
  "OPENMAPX_CAPABILITY_ENDPOINTS",
]);

/**
 * Runtime knobs consumed by Node rather than by our own code, and the
 * connection settings `resolveDatabaseUrl` in
 * `@openmapx/core/service-secret-files` reads for the daemon.
 */
const DECLARED_WITHOUT_SOURCE_READ = new Set(["HOME", "DATABASE_URL", "DATABASE_PASSWORD_FILE"]);

const manifest = JSON.parse(
  readFileSync(join(process.cwd(), "services/data-manager/service.json"), "utf-8"),
) as {
  container: { envFile?: unknown; environment: Record<string, string> };
};

describe("data-manager service environment contract", () => {
  it("does not pass the operator's whole .env into the container", () => {
    expect(
      manifest.container.envFile,
      "data-manager must not receive the operator's credential file",
    ).toBeUndefined();
  });

  it("declares every environment variable read by the daemon", () => {
    const scanned = scannedEnvironmentNames();
    const declared = new Set(Object.keys(manifest.container.environment));
    const missing = [...scanned].filter(
      (name) =>
        !NOT_ENV_LITERALS.has(name) && !INTENTIONALLY_UNDECLARED.has(name) && !declared.has(name),
    );

    expect(missing.sort()).toEqual([]);
  });

  it("does not keep declarations that the daemon never reads", () => {
    const scanned = scannedEnvironmentNames();
    const dead = Object.keys(manifest.container.environment).filter(
      (name) => !DECLARED_WITHOUT_SOURCE_READ.has(name) && !scanned.has(name),
    );

    expect(dead.sort()).toEqual([]);
  });
});
