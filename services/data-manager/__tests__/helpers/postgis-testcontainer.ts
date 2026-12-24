import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

export interface PostgisFixture {
  container: StartedPostgreSqlContainer;
  sql: ReturnType<typeof postgres>;
  connectionString: string;
  stop: () => Promise<void>;
}

// Why this image: the search-index, notable-places and Overture builds use
// PostGIS geometry types and spatial functions, none of which the vanilla
// `postgres` image ships. Use the same reviewed PostGIS release and immutable
// manifest as production.
export async function startPostgis(): Promise<PostgisFixture> {
  const container = await new PostgreSqlContainer(
    "ghcr.io/baosystems/postgis:19-3.7@sha256:3b2dd2f3245f62658591f8e8ca18fc39c3c4d0421d2b48cdcb3dc545a284e731",
  )
    .withDatabase("openmapx_test")
    .withUsername("postgres")
    .withPassword("postgres")
    .withStartupTimeout(60_000)
    .start();
  let sql: ReturnType<typeof postgres> | undefined;
  const close = async () => {
    const errors: unknown[] = [];
    try {
      await sql?.end({ timeout: 2 });
    } catch (error) {
      errors.push(error);
    }
    try {
      await container.stop();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) throw new AggregateError(errors, "PostGIS fixture cleanup failed");
  };
  try {
    const connectionString = container.getConnectionUri();
    sql = postgres(connectionString, { max: 2 });
    // Production shares its client with drizzle, which replaces the client's
    // date and JSON serializers and its date parsers.
    drizzle(sql);
    // The extensions production's PostGIS entrypoint installs; data-manager
    // may not install one itself.
    for (const extension of ["postgis", "pg_trgm", "fuzzystrmatch", "btree_gist"])
      await sql.unsafe(`CREATE EXTENSION IF NOT EXISTS ${extension}`);
    return { container, sql, connectionString, stop: close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "PostGIS fixture setup and cleanup failed", {
        cause: error,
      });
    }
    throw error;
  }
}
