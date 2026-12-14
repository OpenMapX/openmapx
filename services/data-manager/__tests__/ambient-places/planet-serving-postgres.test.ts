import { writeFile } from "node:fs/promises";
import { VectorTile } from "@mapbox/vector-tile";
import { AMBIENT_PLANET_REGION } from "@openmapx/core/ambient-places";
import {
  PUBLISHED_AMBIENT_FEATURES,
  readAmbientPlaceByGers,
  readAmbientTile,
} from "@openmapx/core/ambient-places-server";
import Fastify from "fastify";
import { PbfReader } from "pbf";
import { assert, describe, expect, it } from "vitest";
import { registerAmbientPlacesApi } from "../../src/jobs/ambient-places/api.js";
import { buildAmbientPlaces, resumePlanetPlaces } from "../../src/jobs/ambient-places/build.js";
import { buildSchemaDDL } from "../../src/jobs/overture/schema.js";
import {
  buildSearchIndexIndexesDDL,
  buildSearchIndexSchemaDDL,
} from "../../src/jobs/search-index/schema.js";
import { startPostgis } from "../helpers/postgis-testcontainer.js";
import { startAmbientPostgis } from "./fixture.js";

describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")("global ambient serving", () => {
  it("hides interrupted candidates and serves native IDs on both sides of the dateline", async () => {
    const pg = await startAmbientPostgis();
    const availableBytes = async () => 1024 ** 4;
    try {
      await pg.sql.unsafe(
        buildSearchIndexSchemaDDL("osm_search") +
          buildSearchIndexIndexesDDL("osm_search") +
          buildSchemaDDL("overture_places"),
      );
      await pg.sql.unsafe(`INSERT INTO osm_search.index_state(schema_version,region,source_path,source_fingerprint,current_fingerprint,source_file_identity,epoch,status,place_count,started_at,published_at,updated_at)
        VALUES(1,'planet','fixture','fixture','fixture','fixture-file','world','ready',4,now(),now(),now());
        INSERT INTO osm_search.places(osm_type,osm_id,name,geom,category,tags,importance) VALUES
        ('node',1,'病院 East',ST_Point(179.99999,0,4326),'amenity/hospital','{}',0.8),('node',2,'病院 West',ST_Point(-179.99999,0,4326),'amenity/hospital','{}',0.8),
        ('node',3,'Polar hospital',ST_Point(0,86,4326),'amenity/hospital','{}',0.8),('way',9007199254740993,'東京病院',ST_Point(139.7,35.7,4326),'amenity/hospital','{}',0.8);
        INSERT INTO overture_places.places(gers_id,name,basic_category,geom,h3_r8,confidence,operating_status,release) VALUES
        ('g-tokyo','Tokyo Clinic','hospital',ST_SetSRID(ST_MakePoint(139.7,35.7),4326),x'882f5a3247fffff'::BIGINT,0.9,'open','2026-09-23.1');
        INSERT INTO overture_places.conflation_state(schema_version,release,region,place_count,places_published_at,status,phase,source_fingerprint,completed_at,sources_catalogue)
        VALUES(1,'2026-09-23.1','planet',1,now(),'completed','complete','fixture-file',now(),'[{"sourceId":"overture","name":"Overture Maps"}]');
        INSERT INTO overture_places.poi_conflation_link(osm_type,osm_id,gers_id,match_confidence,distance_m,method,evidence,release)
        VALUES('way',9007199254740993,'g-tokyo',1,0,'fixture','{}','2026-09-23.1')`);
      await expect(
        buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
          availableBytes,
          onProgress: () => {
            throw new Error("stop");
          },
        }),
      ).rejects.toThrow("stop");
      const [stage] = await pg.sql.unsafe("SELECT generation FROM ambient_places.planet_builds");
      assert.isDefined(stage);
      const restarted = Fastify();
      registerAmbientPlacesApi(restarted, pg.sql);
      try {
        const response = await restarted.inject("/ambient-places/status");
        if (process.env.OPENMAPX_GLOBAL_SCREENSHOT_STATUS_PATH)
          await writeFile(
            process.env.OPENMAPX_GLOBAL_SCREENSHOT_STATUS_PATH,
            JSON.stringify(response.json(), null, 2),
          );
        expect(response.json()).toMatchObject({
          active: null,
          building: false,
          progress: { processed: 4, placeCount: 3 },
          candidate: { generation: stage.generation, status: "failed" },
        });
      } finally {
        await restarted.close();
      }
      expect(await readAmbientTile(pg.sql, stage.generation, 13, 0, 4096)).toBeNull();
      expect(await readAmbientPlaceByGers(pg.sql, "g-tokyo")).toBeUndefined();
      const manifest = await resumePlanetPlaces(pg.sql, stage.generation, undefined, {
        availableBytes,
      });
      expect(manifest.placeCount).toBe(3);
      const resolved = await readAmbientPlaceByGers(pg.sql, "g-tokyo");
      expect(resolved).toMatchObject({
        generation: manifest.generation,
        place: { id: "osm:way/9007199254740993", name: "東京病院" },
      });
      expect(resolved?.place.coordinates[0]).toBeCloseTo(139.7, 7);
      expect(resolved?.place.coordinates[1]).toBeCloseTo(35.7, 7);
      for (const x of [0, 8191]) {
        const bytes = await readAmbientTile(pg.sql, manifest.generation, 13, x, 4096);
        assert.exists(bytes);
        const layer = new VectorTile(new PbfReader(bytes)).layers.ambient_places;
        assert.isDefined(layer);
        expect(layer.length).toBe(2);
        const features = Array.from({ length: layer.length }, (_, i) => layer.feature(i));
        expect(features.map((f) => f.properties.id).sort()).toEqual(["osm:node/1", "osm:node/2"]);
        expect(features.map((f) => f.properties.name)).toEqual(
          expect.arrayContaining(["病院 East", "病院 West"]),
        );
        for (const f of features) expect(f.loadGeometry()[0]?.[0]?.x).toBeGreaterThanOrEqual(-64);
        expect(bytes.length).toBeLessThanOrEqual(128 * 1024);
      }
    } finally {
      await pg.stop();
    }
  }, 120000);
  it("prunes retained generations and bounds dense worldwide fixture tiles", async () => {
    const pg = await startPostgis();
    const availableBytes = async () => 1024 ** 4;
    try {
      await pg.sql.unsafe(
        buildSearchIndexSchemaDDL("osm_search") + buildSearchIndexIndexesDDL("osm_search"),
      );
      await pg.sql.unsafe(`INSERT INTO osm_search.index_state(schema_version,region,source_path,source_fingerprint,current_fingerprint,source_file_identity,epoch,status,place_count,started_at,published_at,updated_at)
        VALUES(1,'planet','fixture','fixture','fixture','fixture-file','world-dense','ready',10001,now(),now(),now());
        INSERT INTO osm_search.places(osm_type,osm_id,name,geom,category,tags,importance)
        SELECT 'node',i,'世界 Fixture Hospital '||i,ST_Point(
          CASE i%5 WHEN 0 THEN 139.7 WHEN 1 THEN -74 WHEN 2 THEN 18.42 WHEN 3 THEN 151.2 ELSE -46.63 END,
          CASE i%5 WHEN 0 THEN 35.7 WHEN 1 THEN 40.71 WHEN 2 THEN -33.92 WHEN 3 THEN -33.86 ELSE -23.55 END,
          4326),'amenity/hospital','{}',0.8 FROM generate_series(1,10001) i`);
      const started = performance.now();
      const first = await buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
        availableBytes,
      });
      const publicationMs = performance.now() - started;
      const second = await buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
        availableBytes,
      });
      const z = 16,
        x = Math.floor(((139.7 + 180) / 360) * 2 ** z),
        y = Math.floor(((1 - Math.asinh(Math.tan((35.7 * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z);
      const times: number[] = [];
      let bytes: Buffer | null = null;
      for (let i = 0; i < 20; i++) {
        const t = performance.now();
        bytes = await readAmbientTile(pg.sql, first.generation, z, x, y);
        times.push(performance.now() - t);
      }
      assert.exists(bytes);
      const layer = new VectorTile(new PbfReader(bytes)).layers.ambient_places;
      assert.isDefined(layer);
      expect(layer.length).toBe(256);
      expect(bytes.length).toBeLessThanOrEqual(128 * 1024);
      const plan = await pg.sql.unsafe(
        `EXPLAIN (FORMAT JSON) SELECT id FROM ${PUBLISHED_AMBIENT_FEATURES} f WHERE generation=$1 AND geom && ST_TileEnvelope($2,$3,$4,margin=>64.0/4096)`,
        [first.generation, z, x, y],
      );
      const planText = JSON.stringify(plan);
      expect(planText).toContain(first.generation.replaceAll("-", ""));
      expect(planText).not.toContain(second.generation.replaceAll("-", ""));
      expect(planText).toContain(`features_${first.generation.replaceAll("-", "")}_geom_idx`);
      const [size] = await pg.sql.unsafe("SELECT pg_total_relation_size($1)::TEXT AS bytes", [
        `ambient_places.features_${first.generation.replaceAll("-", "")}`,
      ]);
      assert.isDefined(size);
      const report = {
        fixtureOnly: true,
        sourceRows: 10001,
        continentLocations: ["Tokyo", "New York", "Cape Town", "Sydney", "São Paulo"],
        publishedPlaces: first.placeCount,
        retainedGenerations: 2,
        publicationMs,
        indexedGenerationBytes: Number(size.bytes),
        denseTileFeatures: layer.length,
        denseTileBytes: bytes.length,
        warmTileMs: times,
        warmP95Ms: [...times].sort((a, b) => a - b)[18],
        plan: plan[0]?.["QUERY PLAN"],
      };
      if (process.env.OPENMAPX_GLOBAL_ACCEPTANCE_PATH)
        await writeFile(
          process.env.OPENMAPX_GLOBAL_ACCEPTANCE_PATH,
          JSON.stringify(report, null, 2),
        );
      console.log(
        JSON.stringify({ globalFixture: { ...report, plan: undefined, warmTileMs: undefined } }),
      );
    } finally {
      await pg.stop();
    }
  }, 120000);
});
