import { installDataManagerSchema } from "../helpers/data-manager-schema.js";
import { type PostgisFixture, startPostgis } from "../helpers/postgis-testcontainer.js";

export async function startAmbientPostgis(): Promise<PostgisFixture> {
  const pg = await startPostgis();
  try {
    await installDataManagerSchema(pg.sql);
    return pg;
  } catch (error) {
    await pg.stop();
    throw error;
  }
}
