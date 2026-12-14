import { AMBIENT_PLANET_REGION } from "@openmapx/core/ambient-places";
import {
  PUBLISHED_AMBIENT_FEATURES,
  readAmbientManifest,
  readAmbientPlaceByGers,
} from "@openmapx/core/ambient-places-server";
import { afterEach, assert, beforeEach, describe, expect, it } from "vitest";
import * as publisher from "../../src/jobs/ambient-places/build.js";
import { readPlanetStage } from "../../src/jobs/ambient-places/planet-state.js";
import { buildSchemaDDL } from "../../src/jobs/overture/schema.js";
import {
  buildSearchIndexIndexesDDL,
  buildSearchIndexSchemaDDL,
} from "../../src/jobs/search-index/schema.js";
import type { PostgisFixture } from "../helpers/postgis-testcontainer.js";
import { startAmbientPostgis } from "./fixture.js";

const ample = async () => 1024 ** 4;
describe.skipIf(process.env.OPENMAPX_RUN_DATABASE_TESTS !== "1")(
  "planet ambient publication",
  () => {
    let pg: PostgisFixture;
    beforeEach(async () => {
      pg = await startAmbientPostgis();
    }, 120000);
    afterEach(async () => {
      await pg?.stop();
    });
    async function seed(count = 5) {
      await pg.sql.unsafe(
        `DROP SCHEMA IF EXISTS ambient_places CASCADE; DROP SCHEMA IF EXISTS overture_places CASCADE`,
      );
      await pg.sql.unsafe(
        buildSearchIndexSchemaDDL("osm_search") + buildSearchIndexIndexesDDL("osm_search"),
      );
      await pg.sql.unsafe(
        `INSERT INTO osm_search.index_state(schema_version,region,source_path,source_fingerprint,current_fingerprint,source_file_identity,epoch,status,place_count,started_at,published_at,updated_at)
   VALUES(1,'planet','fixture','fixture','fixture','fixture-file','world-one','ready',$1,now(),now(),now());
   `,
        [count],
      );
      await pg.sql.unsafe(
        `INSERT INTO osm_search.places(osm_type,osm_id,name,geom,category,tags,importance)
   SELECT 'node',i,'世界 Clinic '||i,ST_Point(
    CASE i%4 WHEN 0 THEN 151.2 WHEN 1 THEN 139.7 WHEN 2 THEN -74 ELSE 18.42 END,
    CASE i%4 WHEN 0 THEN -33.86 WHEN 1 THEN 35.7 WHEN 2 THEN 40.71 ELSE -33.92 END,4326),'amenity/hospital',
    CASE WHEN i=4 THEN '{"disused":"yes"}'::JSONB ELSE '{}'::JSONB END,0.8 FROM generate_series(1,$1) i`,
        [count],
      );
    }
    it("publishes continents, native labels and canonical merged/Overture-only IDs", async () => {
      await seed();
      await pg.sql.unsafe(buildSchemaDDL("overture_places"));
      await pg.sql.unsafe(`INSERT INTO overture_places.places(gers_id,name,names,basic_category,geom,h3_r8,confidence,operating_status,release) VALUES
   ('g-tokyo','Tokyo Clinic','{"common":{"en":"Tokyo Clinic"}}','hospital',ST_SetSRID(ST_MakePoint(139.7,35.7),4326),x'882f5a3247fffff'::BIGINT,0.9,'open','2026-09-23.1'),
   ('g-closed','Closed partner',NULL,'hospital',ST_SetSRID(ST_MakePoint(151.2,-33.86),4326),x'88be0e222bfffff'::BIGINT,0.9,'open','2026-09-23.1'),
   ('g-brazil','Café São Paulo',NULL,'cafe',ST_SetSRID(ST_MakePoint(-46.63,-23.55),4326),x'88a8100c39fffff'::BIGINT,0.9,'open','2026-09-23.1');
   INSERT INTO overture_places.conflation_state(schema_version,release,region,place_count,places_published_at,status,phase,source_fingerprint,completed_at,sources_catalogue)
   VALUES(1,'2026-09-23.1','planet',3,now(),'completed','complete','fixture-file',now(),'[{"sourceId":"overture","name":"Overture Maps"}]');
   INSERT INTO overture_places.poi_conflation_link(osm_type,osm_id,gers_id,match_confidence,distance_m,method,evidence,release)
   VALUES('node',1,'g-tokyo',1,0,'fixture','{}','2026-09-23.1'),('node',4,'g-closed',1,0,'fixture','{}','2026-09-23.1')`);
      const result = await publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
        availableBytes: ample,
      });
      expect(result).toMatchObject({
        placeCount: 5,
        region: { coverage: "planet" },
        sources: { osm: { count: 4 }, overture: { count: 3 } },
      });
      const rows = await pg.sql.unsafe(
        `SELECT id,name,name_en,sources FROM ${PUBLISHED_AMBIENT_FEATURES} f ORDER BY id`,
      );
      expect(rows).toHaveLength(5);
      expect(rows.find((r) => r.id === "osm:node/1")).toMatchObject({
        name: "世界 Clinic 1",
        name_en: "Tokyo Clinic",
        sources: "osm,overture",
      });
      expect(rows.find((r) => r.id === "overture:g-brazil")).toMatchObject({
        name: "Café São Paulo",
      });
      expect(rows.some((r) => r.id === "osm:node/4" || r.id === "overture:g-closed")).toBe(false);
      expect((await readAmbientManifest(pg.sql))?.generation).toBe(result.generation);
      const [storage] = await pg.sql.unsafe(
        `SELECT count(*)::INT AS partitions FROM pg_inherits WHERE inhparent='ambient_places.features'::regclass`,
      );
      expect(storage?.partitions).toBe(1);
    }, 60000);
    it.each([
      { status: "temporarily_closed", confidence: 0.9 },
      { status: "open", confidence: null },
    ])(
      "retains accepted GERS aliases without excluded Overture fields: %j",
      async ({ status, confidence }) => {
        await seed();
        await pg.sql.unsafe(buildSchemaDDL("overture_places"));
        await pg.sql.unsafe(
          `INSERT INTO overture_places.places(gers_id,name,names,basic_category,geom,h3_r8,confidence,operating_status,sources,release)
        VALUES('g-excluded','Excluded partner','{"common":{"en":"Do not import"}}','hospital',ST_SetSRID(ST_MakePoint(139.7,35.7),4326),x'882f5a3247fffff'::BIGINT,$1,$2,'[{"property":"/names/primary","dataset":"meta"}]','2026-09-23.1')`,
          [confidence, status],
        );
        await pg.sql.unsafe(`INSERT INTO overture_places.conflation_state(schema_version,release,region,place_count,places_published_at,status,phase,source_fingerprint,completed_at,sources_catalogue)
        VALUES(1,'2026-09-23.1','planet',1,now(),'completed','complete','fixture-file',now(),'[{"sourceId":"overture","name":"Captured GERS identity"},{"sourceId":"meta-places","name":"Excluded name supplier"}]');
        INSERT INTO overture_places.poi_conflation_link(osm_type,osm_id,gers_id,match_confidence,distance_m,method,evidence,release)
        VALUES('node',1,'g-excluded',1,0,'fixture','{}','2026-09-23.1')`);
        const result = await publisher.buildAmbientPlaces(
          pg.sql,
          AMBIENT_PLANET_REGION,
          undefined,
          { availableBytes: ample },
        );
        expect(result.placeCount).toBe(4);
        expect(await readAmbientPlaceByGers(pg.sql, "g-excluded")).toMatchObject({
          generation: result.generation,
          place: { id: "osm:node/1", gersId: "g-excluded", name: "世界 Clinic 1", sources: "osm" },
        });
        const excluded = await readAmbientPlaceByGers(pg.sql, "g-excluded");
        assert.exists(excluded);
        const resolved = excluded.place;
        expect(resolved.fieldContributors?.gersId).toEqual([
          { sourceId: "overture", name: "Captured GERS identity" },
        ]);
        expect(resolved.contributors?.some((receipt) => receipt.sourceId === "meta-places")).toBe(
          false,
        );
        expect(
          (await readAmbientPlaceByGers(pg.sql, "g-excluded"))?.place.names.en,
        ).toBeUndefined();
      },
      60000,
    );
    it("commits bounded checkpoints before progress and resumes without duplicate rows", async () => {
      await seed(2001);
      await expect(
        publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
          availableBytes: ample,
          onProgress: async (p) => {
            if (p.processed === 2000) {
              const [row] = await pg.sql.unsafe(
                `SELECT checkpoint->>'processed' AS processed FROM ambient_places.planet_builds`,
              );
              expect(row?.processed).toBe("2000");
              expect(await readAmbientManifest(pg.sql)).toBeNull();
              throw new Error("stop after committed page");
            }
          },
        }),
      ).rejects.toThrow("stop after committed page");
      const [stage] = await pg.sql.unsafe(
        `SELECT generation,status,checkpoint FROM ambient_places.planet_builds`,
      );
      assert.isDefined(stage);
      expect(stage.status).toBe("failed");
      expect(stage.checkpoint.placeCount).toBe(1999);
      await pg.sql.unsafe(
        `UPDATE ambient_places.generations SET manifest=jsonb_set(manifest,'{version}','2') WHERE id=$1`,
        [stage.generation],
      );
      await expect(
        publisher.resumePlanetPlaces(pg.sql, stage.generation, undefined, {
          availableBytes: ample,
        }),
      ).rejects.toThrow("attribution format changed");
      await pg.sql.unsafe(
        `UPDATE ambient_places.generations SET manifest=jsonb_set(manifest,'{version}','1') WHERE id=$1`,
        [stage.generation],
      );
      const result = await publisher.resumePlanetPlaces(pg.sql, stage.generation, undefined, {
        availableBytes: ample,
      });
      expect(result.placeCount).toBe(2000);
      const [counts] = await pg.sql.unsafe(
        `SELECT count(*)::INT AS n,count(DISTINCT id)::INT AS unique FROM ${PUBLISHED_AMBIENT_FEATURES} f`,
      );
      expect(counts).toEqual({ n: 2000, unique: 2000 });
    }, 60000);
    it("refuses to resume a candidate missing its storage after rollback and allows discarding it", async () => {
      await seed(2001);
      const interrupt = () =>
        publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
          availableBytes: ample,
          onProgress: async (p) => {
            if (p.processed === 2000) throw new Error("stop after committed page");
          },
        });
      const relations = async (pattern: string) =>
        (
          await pg.sql.unsafe<{ name: string }[]>(
            `SELECT relname AS name FROM pg_class WHERE relnamespace='ambient_places'::regnamespace AND relname LIKE $1
             UNION ALL SELECT conname FROM pg_constraint WHERE connamespace='ambient_places'::regnamespace AND conname LIKE $1
             ORDER BY 1`,
            [pattern],
          )
        ).map(({ name }) => name);
      await expect(interrupt()).rejects.toThrow("stop after committed page");
      const [stage] = await pg.sql.unsafe(`SELECT generation FROM ambient_places.planet_builds`);
      assert.isDefined(stage);
      const hex = String(stage.generation).replaceAll("-", "");
      expect(await relations(`%${hex}%`)).toEqual([
        `candidate_${hex}`,
        `candidate_${hex}_generation_check`,
        `candidate_${hex}_geom_idx`,
        `candidate_${hex}_gers_id_idx`,
        `candidate_${hex}_pkey`,
        `candidate_${hex}_pkey`,
      ]);

      const result = await publisher.resumePlanetPlaces(pg.sql, stage.generation, undefined, {
        availableBytes: ample,
      });
      expect(result).toMatchObject({ generation: stage.generation, placeCount: 2000 });
      const [counts] = await pg.sql.unsafe(
        `SELECT count(*)::INT AS n,count(DISTINCT id)::INT AS unique FROM ${PUBLISHED_AMBIENT_FEATURES} f`,
      );
      expect(counts).toEqual({ n: 2000, unique: 2000 });
      expect(await relations(`%${hex}%`)).toEqual([
        `features_${hex}`,
        `features_${hex}_generation_check`,
        `features_${hex}_geom_idx`,
        `features_${hex}_gers_id_idx`,
        `features_${hex}_pkey`,
        `features_${hex}_pkey`,
      ]);

      await expect(interrupt()).rejects.toThrow("stop after committed page");
      const [restored] = await pg.sql.unsafe(
        `SELECT b.generation FROM ambient_places.planet_builds b JOIN ambient_places.generations g ON g.id=b.generation WHERE g.publication_status='staging'`,
      );
      assert.isDefined(restored);
      // A rollback snapshot retains published sources but omits candidate storage.
      // pg_restore recreates every source table under a new OID.
      const [before] = await pg.sql.unsafe(`SELECT 'osm_search.places'::regclass::OID AS oid`);
      await pg.sql.unsafe(
        `DROP TABLE ambient_places.candidate_${String(restored.generation).replaceAll("-", "")};
         ALTER SCHEMA osm_search RENAME TO osm_search_dumped;
         ${buildSearchIndexSchemaDDL("osm_search")}${buildSearchIndexIndexesDDL("osm_search")}
         INSERT INTO osm_search.index_state SELECT * FROM osm_search_dumped.index_state;
         INSERT INTO osm_search.places SELECT * FROM osm_search_dumped.places;
         DROP SCHEMA osm_search_dumped CASCADE`,
      );
      const [after] = await pg.sql.unsafe(`SELECT 'osm_search.places'::regclass::OID AS oid`);
      expect(after?.oid).not.toBe(before?.oid);
      await expect(
        publisher.resumePlanetPlaces(pg.sql, restored.generation, undefined, {
          availableBytes: ample,
        }),
      ).rejects.toThrow(/rows are not in the database.*discard it and build again/);
      expect(await readPlanetStage(pg.sql)).toMatchObject({ generation: restored.generation });
      await publisher.discardPlanetPlaces(pg.sql, restored.generation);
      expect(await readPlanetStage(pg.sql)).toBeNull();
      expect(await relations("candidate_%")).toEqual([]);
      expect((await readAmbientManifest(pg.sql))?.generation).toBe(stage.generation);
      const rebuilt = await publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
        availableBytes: ample,
      });
      expect(rebuilt.placeCount).toBe(2000);
      expect((await readAmbientManifest(pg.sql))?.generation).toBe(rebuilt.generation);
    }, 60000);
    it("refuses resume after a same-release link revision, then discards only unpublished storage", async () => {
      await seed();
      await pg.sql.unsafe(buildSchemaDDL("overture_places"));
      await pg.sql.unsafe(`INSERT INTO overture_places.places(gers_id,name,basic_category,geom,h3_r8,release) VALUES('g','Tokyo','hospital',ST_SetSRID(ST_MakePoint(139.7,35.7),4326),x'882f5a3247fffff'::BIGINT,'2026-09-23.1');
   INSERT INTO overture_places.conflation_state(schema_version,release,region,place_count,places_published_at,status,phase,source_fingerprint,completed_at,sources_catalogue) VALUES(1,'2026-09-23.1','planet',1,now(),'completed','complete','fixture-file',now(),'[{"sourceId":"overture","name":"Overture Maps"}]')`);
      await expect(
        publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
          availableBytes: ample,
          onProgress: () => {
            throw new Error("stop");
          },
        }),
      ).rejects.toThrow("stop");
      const [stage] = await pg.sql.unsafe(`SELECT generation FROM ambient_places.planet_builds`);
      assert.isDefined(stage);
      await pg.sql.unsafe(
        `UPDATE overture_places.conflation_state SET attempt_count=attempt_count+1,completed_at=clock_timestamp()`,
      );
      await expect(
        publisher.resumePlanetPlaces(pg.sql, stage.generation, undefined, {
          availableBytes: ample,
        }),
      ).rejects.toThrow(/sources changed/i);
      await publisher.discardPlanetPlaces(pg.sql, stage.generation);
      const [empty] = await pg.sql.unsafe(
        `SELECT count(*)::INT AS n FROM ambient_places.generations`,
      );
      expect(empty?.n).toBe(0);
      const complete = await publisher.buildAmbientPlaces(
        pg.sql,
        AMBIENT_PLANET_REGION,
        undefined,
        { availableBytes: ample },
      );
      await expect(publisher.discardPlanetPlaces(pg.sql, complete.generation)).rejects.toThrow(
        /published/i,
      );
    }, 60000);
    it("holds source/pointer admission between commits and preserves the checkpoint after backend loss", async () => {
      await seed(2001);
      await expect(
        publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
          availableBytes: ample,
          onProgress: async (p) => {
            if (p.processed !== 2000) return;
            await expect(publisher.setAmbientEnabled(pg.sql, false)).rejects.toThrow(/running/);
            for (const key of [1, 2]) {
              await pg.sql.begin(async (tx) => {
                const [lock] = await tx.unsafe(
                  "SELECT pg_try_advisory_xact_lock(1330466120,$1) AS locked",
                  [key],
                );
                expect(lock?.locked).toBe(false);
              });
            }
            const [backend] = await pg.sql.unsafe(
              "SELECT pid FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=139399 AND granted",
            );
            assert.isDefined(backend);
            await pg.sql.unsafe("SELECT pg_terminate_backend($1)", [backend.pid]);
          },
        }),
      ).rejects.toThrow();
      const [stage] = await pg.sql.unsafe(
        "SELECT generation,checkpoint FROM ambient_places.planet_builds",
      );
      assert.isDefined(stage);
      expect(stage.checkpoint.processed).toBe(2000);
      expect(await readAmbientManifest(pg.sql)).toBeNull();
      const result = await publisher.resumePlanetPlaces(pg.sql, stage.generation, undefined, {
        availableBytes: ample,
      });
      expect(result.placeCount).toBe(2000);
    }, 60000);
    it("fails closed on count mismatch, policy revision and output admission", async () => {
      await seed();
      const active = await publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
        availableBytes: ample,
      });
      await pg.sql.unsafe("UPDATE osm_search.index_state SET place_count=6");
      await expect(
        publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
          availableBytes: ample,
        }),
      ).rejects.toThrow(/count validation/);
      const [stage] = await pg.sql.unsafe(
        "SELECT generation FROM ambient_places.planet_builds WHERE status='failed'",
      );
      assert.isDefined(stage);
      await pg.sql.unsafe(
        "UPDATE ambient_places.generations SET manifest=jsonb_set(manifest,'{policyVersion}','999') WHERE id=$1",
        [stage.generation],
      );
      await expect(
        publisher.resumePlanetPlaces(pg.sql, stage.generation, undefined, {
          availableBytes: ample,
        }),
      ).rejects.toThrow(/policy changed/);
      await publisher.discardPlanetPlaces(pg.sql, stage.generation);
      await pg.sql.unsafe("UPDATE osm_search.index_state SET place_count=5");
      const previous = process.env.AMBIENT_PLANET_MAX_PLACES;
      process.env.AMBIENT_PLANET_MAX_PLACES = "1";
      try {
        await expect(
          publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
            availableBytes: ample,
          }),
        ).rejects.toThrow(/exceeds 1 places/);
      } finally {
        if (previous === undefined) delete process.env.AMBIENT_PLANET_MAX_PLACES;
        else process.env.AMBIENT_PLANET_MAX_PLACES = previous;
      }
      expect((await readAmbientManifest(pg.sql))?.generation).toBe(active.generation);
      const [count] = await pg.sql.unsafe(
        `SELECT count(*)::INT AS n FROM ${PUBLISHED_AMBIENT_FEATURES} f WHERE generation<>$1`,
        [active.generation],
      );
      expect(count?.n).toBe(0);
    }, 60000);
    it("retires expired planet partitions, retains leases and supports pointer rollback", async () => {
      await seed();
      const build = () =>
        publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
          availableBytes: ample,
        });
      const first = await build();
      const second = await build();
      const third = await build();
      await publisher.rollbackAmbientPlaces(pg.sql);
      expect((await readAmbientManifest(pg.sql))?.generation).toBe(second.generation);
      await publisher.rollbackAmbientPlaces(pg.sql);
      expect((await readAmbientManifest(pg.sql))?.generation).toBe(third.generation);
      await pg.sql.unsafe(
        "UPDATE ambient_places.generations SET cache_lease_until=now()-interval '1 second' WHERE id=$1",
        [first.generation],
      );
      const fourth = await build();
      const rows = await pg.sql.unsafe("SELECT id FROM ambient_places.generations");
      expect(rows.map((r) => r.id)).toEqual(
        expect.arrayContaining([second.generation, third.generation, fourth.generation]),
      );
      expect(rows.some((r) => r.id === first.generation)).toBe(false);
      const [partitions] = await pg.sql.unsafe(
        "SELECT count(*)::INT AS n FROM pg_inherits WHERE inhparent='ambient_places.features'::regclass",
      );
      expect(partitions?.n).toBe(3);
      // The retired generation's table is dropped, not only detached.
      const [retired] = await pg.sql.unsafe("SELECT to_regclass($1) IS NULL AS dropped", [
        `ambient_places.features_${first.generation.replaceAll("-", "")}`,
      ]);
      expect(retired?.dropped).toBe(true);
    }, 60000);
    it("requires complete matching planet sources and reports disk failure without switching active", async () => {
      await seed();
      const active = await publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
        availableBytes: ample,
      });
      await pg.sql.unsafe(`UPDATE osm_search.index_state SET schema_version=schema_version+1`);
      await expect(
        publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
          availableBytes: ample,
        }),
      ).rejects.toThrow(/current builder/i);
      await pg.sql.unsafe(
        `UPDATE osm_search.index_state SET schema_version=schema_version-1,region='europe/germany'`,
      );
      await expect(
        publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
          availableBytes: ample,
        }),
      ).rejects.toThrow(/planet/i);
      await pg.sql.unsafe(`UPDATE osm_search.index_state SET region='planet'`);
      await expect(
        publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
          availableBytes: async () => 1,
        }),
      ).rejects.toThrow(/disk/i);
      await pg.sql.unsafe("UPDATE osm_search.index_state SET place_count=0");
      await expect(
        publisher.buildAmbientPlaces(pg.sql, AMBIENT_PLANET_REGION, undefined, {
          availableBytes: ample,
        }),
      ).rejects.toThrow(/empty/i);
      expect((await readAmbientManifest(pg.sql))?.generation).toBe(active.generation);
    }, 60000);
  },
);
