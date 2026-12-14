import { readFile } from "node:fs/promises";
import type postgres from "postgres";
import { type PostgisFixture, startPostgis } from "../helpers/postgis-testcontainer.js";

/** These isolated publication fixtures otherwise have no API migrations. */
export async function installAmbientSetting(sql: postgres.Sql): Promise<void> {
  const migration = new URL(
    "../../../../apps/api/src/db/migrations/0013_ambient_places_setting.sql",
    import.meta.url,
  );
  await sql.unsafe("CREATE SCHEMA IF NOT EXISTS data_manager");
  await sql.unsafe(await readFile(migration, "utf8"));
}

export async function startAmbientPostgis(): Promise<PostgisFixture> {
  const pg = await startPostgis();
  try {
    await installAmbientSetting(pg.sql);
    return pg;
  } catch (error) {
    await pg.stop();
    throw error;
  }
}
