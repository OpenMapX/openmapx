import { DATABASE_SESSION_TIME_ZONE } from "@openmapx/core/database-session";
import { assertProductionDatabaseUrlSecret } from "@openmapx/core/deployment-secret-policy";
import { resolveDatabaseUrl } from "@openmapx/core/service-secret-files";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

// postgres.js otherwise prints notices to stdout, corrupting JSON replies
// from one-shot host commands. SQL errors still reject their queries.
const clientOptions = { onnotice: false } as const;

const connectionString = resolveDatabaseUrl(
  "postgresql://postgres:postgres@localhost:5432/openmapx",
);

assertProductionDatabaseUrlSecret(connectionString, process.env.NODE_ENV);

/**
 * Sessions, admin, saved data and control work. No statement timeout: control
 * transactions and saved imports have no audited upper bound.
 */
export const sql = postgres(connectionString, {
  ...clientOptions,
  max: 10,
  connect_timeout: 10,
  idle_timeout: 60,
  connection: { application_name: "openmapx-api", TimeZone: DATABASE_SESSION_TIME_ZONE },
});

/**
 * Public request-path SQL that integrations run through `ctx.db` (POI search,
 * notable places, aliases, Overture). Its own small pool keeps a slow search
 * from taking the connections sessions and admin need, and the server ends a
 * statement after 5 seconds so a pathological query degrades the provider
 * instead of holding a connection.
 */
export const integrationSql = postgres(connectionString, {
  ...clientOptions,
  max: 4,
  connect_timeout: 10,
  idle_timeout: 60,
  connection: {
    application_name: "openmapx-api-integrations",
    statement_timeout: 5000,
    TimeZone: DATABASE_SESSION_TIME_ZONE,
  },
});

/**
 * Transactions integrations run through `ctx.db.transaction`. Each sets its
 * own statement and idle-in-transaction timeouts; the pool's 30-second
 * statement timeout only bounds those first statements. Two connections keep
 * long transactions away from the request-path pool above and the main pool.
 */
export const extensionSql = postgres(connectionString, {
  ...clientOptions,
  max: 2,
  connect_timeout: 10,
  idle_timeout: 60,
  connection: {
    application_name: "openmapx-api-extensions",
    statement_timeout: 30000,
    TimeZone: DATABASE_SESSION_TIME_ZONE,
  },
});

/**
 * Ambient place tiles. A map view asks for many of them at once, so they wait
 * for each other here instead of taking the main pool's connections.
 */
export const ambientTileSql = postgres(connectionString, {
  ...clientOptions,
  max: 4,
  connect_timeout: 10,
  idle_timeout: 60,
  connection: {
    application_name: "openmapx-api-ambient-tiles",
    statement_timeout: 2000,
    TimeZone: DATABASE_SESSION_TIME_ZONE,
  },
});

export const db = drizzle(sql, { schema });

/**
 * One connection for startup migrations, so the migration lock and the
 * migration transaction share a session. Operators find it in
 * `pg_stat_activity` by its application name. `settings` are further
 * server parameters for the whole session; set at connection time, they are
 * what `RESET ALL` returns to.
 */
export function openMigrationSession(settings: Record<string, string> = {}) {
  return postgres(connectionString, {
    ...clientOptions,
    max: 1,
    connection: {
      ...settings,
      application_name: "openmapx-api-migrations",
      TimeZone: DATABASE_SESSION_TIME_ZONE,
    },
  });
}
