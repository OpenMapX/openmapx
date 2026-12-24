import { fileURLToPath } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import * as schema from "../db/schema";

/** Never consumes DATABASE_URL: all migrations and requests use a disposable database. */
export async function createMigratedPostgresFixture() {
  const { container: _container, ...fixture } = await createMigratedPostgresContainer();
  return fixture;
}

/** The migrated fixture together with its container, for tests that run a
 * PostgreSQL client tool such as pg_dump inside it. */
export async function createMigratedPostgresContainer() {
  const container = await new PostgreSqlContainer(
    "ghcr.io/baosystems/postgis:19-3.7@sha256:3b2dd2f3245f62658591f8e8ca18fc39c3c4d0421d2b48cdcb3dc545a284e731",
  )
    .withDatabase("openmapx_test")
    .withUsername("postgres")
    .withPassword("postgres")
    .withStartupTimeout(60_000)
    .start();
  const sql = postgres(container.getConnectionUri(), { max: 4 });
  const db = drizzle(sql, { schema });
  const stop = async () => {
    try {
      await sql.end({ timeout: 2 });
    } finally {
      await container.stop();
    }
  };
  try {
    await sql`CREATE EXTENSION IF NOT EXISTS postgis`;
    await migrate(db, {
      migrationsFolder: fileURLToPath(new URL("../db/migrations", import.meta.url)),
    });
    return { sql, db, stop, connectionUri: container.getConnectionUri(), container };
  } catch (error) {
    await stop();
    throw error;
  }
}
