-- OpenConditions' traffic-flow tile function, everything it calls and the
-- function that grants its consumers' roles, copied from OpenConditions'
-- migrations (packages/core/drizzle at 1ef478325). The tables it reads
-- and their indexes come from 0000_baseline.sql; the functions
-- come from 0001_database_objects.sql, with the REVOKE that follows it there, without
-- their comments, and with their schema renamed from conditions to
-- flow_provider, since the tile function depends on no provider's schema
-- name. The ingest service calls grant_consumer_roles() after every migrate.
CREATE TABLE "flow_provider"."public_license_policy" (
	"license" text PRIMARY KEY NOT NULL
);
CREATE TABLE "flow_provider"."road_graph_state" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"profile_generation" text,
	"generation" text NOT NULL,
	"status" text DEFAULT 'ready' NOT NULL,
	"regions" jsonb NOT NULL,
	"highway_classes" jsonb NOT NULL,
	"pbf_provenance" jsonb NOT NULL,
	"imported_at" timestamp with time zone NOT NULL,
	"activated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "road_graph_state_singleton_check" CHECK ("flow_provider"."road_graph_state"."singleton" IS TRUE)
);
CREATE TABLE "flow_provider"."road_segment" (
	"segment_id" text PRIMARY KEY NOT NULL,
	"way_id" bigint NOT NULL,
	"dir" text NOT NULL,
	"geom" geometry(Geometry, 4326) NOT NULL,
	"highway" text NOT NULL,
	"ref" text,
	"length_m" double precision NOT NULL,
	"min_zoom" smallint NOT NULL,
	"free_flow_kph" double precision,
	"openlr" text,
	"computed_at" timestamp with time zone NOT NULL
);
CREATE TABLE "flow_provider"."segment_speed" (
	"segment_id" text NOT NULL,
	"from_fraction" double precision NOT NULL,
	"to_fraction" double precision NOT NULL,
	"speed_sites" bigint[],
	"current_kph" double precision,
	"free_flow_kph" double precision,
	"speed_ratio" double precision,
	"los" text NOT NULL,
	"confidence" text NOT NULL,
	"source_tier" text,
	"contributing" text[],
	"is_estimated" boolean DEFAULT false NOT NULL,
	"native_field_sources" jsonb,
	"field_sources" jsonb,
	"field_contributors" jsonb,
	"field_lineage_complete" jsonb,
	"permission_licenses" text[],
	"observed_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	CONSTRAINT "segment_speed_pkey" PRIMARY KEY("segment_id","from_fraction","to_fraction"),
	CONSTRAINT "segment_speed_extent_check" CHECK (0 <= "flow_provider"."segment_speed"."from_fraction" AND "flow_provider"."segment_speed"."from_fraction" <= "flow_provider"."segment_speed"."to_fraction" AND "flow_provider"."segment_speed"."to_fraction" <= 1),
	CONSTRAINT "segment_speed_los_check" CHECK ("los" IN ('free_flow', 'heavy', 'queuing', 'stationary', 'blocked', 'unknown')),
	CONSTRAINT "segment_speed_confidence_check" CHECK ("confidence" IN ('measured', 'estimated'))
);
CREATE TABLE "flow_provider"."segment_speed_publication" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	"graph_generation" text,
	"travel_times_ready" boolean NOT NULL,
	CONSTRAINT "segment_speed_publication_singleton_check" CHECK ("flow_provider"."segment_speed_publication"."singleton" IS TRUE)
);
CREATE TABLE "flow_provider"."source" (
	"id" text PRIMARY KEY NOT NULL,
	"domain" text NOT NULL,
	"format" text NOT NULL,
	"product" text NOT NULL,
	"access_mode" text NOT NULL,
	"tier" text NOT NULL,
	"country" text,
	"subdivision" text,
	"operator" text NOT NULL,
	"license" text NOT NULL,
	"license_url" text,
	"attribution" text NOT NULL,
	"credit_name" text,
	"credit_url" text,
	"credit_notice" text,
	"rights" jsonb,
	"effective_policy" jsonb DEFAULT '{"permissions":{"display":"unknown","redistribute":"unknown","derive":"unknown","retain":"unknown","commercial":"unknown"},"duties":{"attributionRequired":null,"changeNotice":null,"shareAlike":false,"notices":[]},"denied":[],"hold":null}'::jsonb NOT NULL,
	"effective_reason" text DEFAULT 'declared' NOT NULL,
	"policy_generation" bigint DEFAULT 0 NOT NULL,
	"effective_since" timestamp with time zone DEFAULT now() NOT NULL,
	"withheld" text[] GENERATED ALWAYS AS (array_remove(ARRAY[CASE WHEN "effective_policy" #>> '{permissions,display}' = 'no' THEN 'read' END, CASE WHEN "effective_policy" #>> '{permissions,display}' = 'no' OR "effective_policy" #>> '{permissions,redistribute}' IS DISTINCT FROM 'yes' OR "effective_policy" #>> '{duties,shareAlike}' = 'true' THEN 'share' END, CASE WHEN "effective_policy" #>> '{permissions,display}' = 'no' OR "effective_policy" #>> '{permissions,retain}' = 'no' OR "effective_policy" #>> '{permissions,redistribute}' IS DISTINCT FROM 'yes' OR "effective_policy" #>> '{duties,shareAlike}' = 'true' THEN 'copy' END, CASE WHEN "effective_policy" #>> '{permissions,display}' = 'no' OR "effective_policy" #>> '{permissions,derive}' = 'no' THEN 'derive' END, CASE WHEN "effective_policy" #>> '{permissions,display}' = 'no' OR "effective_policy" #>> '{permissions,redistribute}' IS DISTINCT FROM 'yes' OR "effective_policy" #>> '{permissions,derive}' IS DISTINCT FROM 'yes' OR "effective_policy" #>> '{duties,shareAlike}' = 'true' THEN 'share_derived' END, CASE WHEN "effective_policy" #>> '{permissions,retain}' = 'no' THEN 'keep' END]::text[], NULL)) STORED NOT NULL,
	"copy_withheld_since" timestamp with time zone,
	"pending_removal" jsonb,
	"fusion_withheld" text[],
	"fusion_tier" text,
	"fusion_licenses" text,
	"fusion_stale" boolean,
	"fusion_fresh_since" timestamp with time zone,
	"cadence_sec" integer NOT NULL,
	"freshness_window_sec" integer NOT NULL,
	"raw_retention" text,
	"extras_allow" text[] DEFAULT '{}'::text[] NOT NULL,
	"extras_federate" boolean DEFAULT false NOT NULL,
	"lane_numbering" text,
	"parent_source_id" text,
	"policy_ids" text[],
	"selection_state" text,
	"active" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "source_access_mode_check" CHECK ("access_mode" IN ('bulk', 'on_demand')),
	CONSTRAINT "source_tier_check" CHECK ("tier" IN ('authoritative', 'operator', 'aggregator', 'community'))
);
CREATE TABLE "flow_provider"."instance_identity" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"instance_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"database_oid" bigint,
	"system_identifier" bigint,
	CONSTRAINT "instance_identity_id_check" CHECK ("flow_provider"."instance_identity"."id" = 1),
	CONSTRAINT "instance_identity_instance_id_check" CHECK (length("instance_id") <= 253 AND "instance_id" ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$')
);
CREATE TABLE "flow_provider"."instance_recovery" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"origin" text DEFAULT 'setup' NOT NULL,
	"export_digest" text,
	"exported_at" timestamp with time zone NOT NULL,
	"exported_revision" bigint NOT NULL,
	"restored_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resumed_at" timestamp with time zone,
	"report" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "instance_recovery_id_check" CHECK ("flow_provider"."instance_recovery"."id" = 1),
	CONSTRAINT "instance_recovery_origin_check" CHECK ("origin" IN ('setup', 'database')),
	CONSTRAINT "instance_recovery_digest_check" CHECK (("flow_provider"."instance_recovery"."origin" = 'setup') = ("flow_provider"."instance_recovery"."export_digest" IS NOT NULL)),
	CONSTRAINT "instance_recovery_order_check" CHECK ("flow_provider"."instance_recovery"."resumed_at" >= "flow_provider"."instance_recovery"."restored_at")
);
CREATE INDEX "road_segment_geom_idx" ON "flow_provider"."road_segment" USING gist ("geom");
CREATE INDEX "road_segment_way_id_idx" ON "flow_provider"."road_segment" USING btree ("way_id");
CREATE INDEX "road_segment_min_zoom_idx" ON "flow_provider"."road_segment" USING btree ("min_zoom");
CREATE FUNCTION "flow_provider".this_database(OUT oid bigint, OUT cluster bigint)
LANGUAGE plpgsql STABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  SELECT d.oid::bigint INTO this_database.oid FROM pg_database d WHERE d.datname = current_database();
  IF has_function_privilege('pg_control_system()', 'EXECUTE') THEN
    SELECT s.system_identifier INTO this_database.cluster FROM pg_control_system() s;
  END IF;
END;
$$;
CREATE FUNCTION "flow_provider".instance_is_held() RETURNS boolean
LANGUAGE plpgsql STABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN EXISTS (SELECT FROM flow_provider.instance_recovery WHERE resumed_at IS NULL)
    OR EXISTS (SELECT FROM flow_provider.instance_identity i, flow_provider.this_database() here
                WHERE i.database_oid <> here.oid OR i.system_identifier <> here.cluster);
END;
$$;
CREATE FUNCTION flow_provider.flow_osm_credit()
RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT '[{"sourceId":"openstreetmap","name":"OpenStreetMap","url":"https://www.openstreetmap.org/copyright","licensing":{"version":1,"bindings":[{"scope":"data","subject":"OpenStreetMap","license":{"kind":"spdx","expression":"ODbL-1.0"}}]},"attributionText":"© OpenStreetMap contributors"}]'::jsonb;
$$;
CREATE FUNCTION flow_provider.flow_public_licenses(licenses text[])
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT licenses IS NOT NULL AND cardinality(licenses) > 0
    AND NOT EXISTS (SELECT 1 FROM unnest(licenses) l(license)
      WHERE l.license IS NULL OR NOT EXISTS (
        SELECT 1 FROM flow_provider.public_license_policy p WHERE p.license = l.license));
$$;
CREATE FUNCTION flow_provider.segment_speeds_current()
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT EXISTS (
    SELECT 1 FROM flow_provider.segment_speed_publication p
      JOIN flow_provider.road_graph_state g ON g.singleton AND g.status = 'ready'
        AND g.generation = p.graph_generation
     WHERE p.published_at <= statement_timestamp()
       AND p.published_at > statement_timestamp() - interval '15 minutes')
     AND NOT flow_provider.instance_is_held();
$$;
CREATE FUNCTION flow_provider.segment_flow(z integer, x integer, y integer, query_params json)
RETURNS bytea AS $$
DECLARE bounds geometry := ST_TileEnvelope(z, x, y); mvt bytea;
  speeds_current boolean := flow_provider.segment_speeds_current();
BEGIN
  SELECT ST_AsMVT(t, 'segment_flow', 4096, 'geom') INTO mvt FROM (
    SELECT s.segment_id, s.dir, s.highway,
      sp.from_fraction, sp.to_fraction, sp.speed_ratio, sp.los, sp.confidence, sp.current_kph, sp.free_flow_kph,
      1 AS lineage_version,
      COALESCE(sp.field_sources, jsonb_build_object('geometry', jsonb_build_array('openstreetmap')))::text AS field_sources,
      COALESCE(sp.field_contributors, jsonb_build_object('geometry', flow_provider.flow_osm_credit()))::text AS field_contributors,
      COALESCE(sp.field_lineage_complete, jsonb_build_object('geometry',true,'speed',sp.current_kph IS NULL,'freeFlow',sp.free_flow_kph IS NULL,'ratio',sp.speed_ratio IS NULL,'los',sp.los IS NULL,'confidence',sp.confidence IS NULL))::text AS field_lineage_complete,
      ST_AsMVTGeom(ST_Transform(CASE WHEN sp.segment_id IS NULL THEN s.geom ELSE ST_LineSubstring(s.geom, sp.from_fraction, sp.to_fraction) END, 3857), bounds, 4096, 64, true) AS geom
    FROM flow_provider.road_segment s
    LEFT JOIN flow_provider.segment_speed sp ON speeds_current AND sp.segment_id = s.segment_id
      AND sp.expires_at > statement_timestamp()
      AND flow_provider.flow_public_licenses(sp.permission_licenses)
      AND NOT EXISTS (SELECT 1 FROM flow_provider.source scope_source
        WHERE scope_source.id = ANY(sp.contributing)
          AND (scope_source.pending_removal IS NOT NULL OR scope_source.withheld @> '{share_derived}'))
    WHERE s.min_zoom <= z AND s.geom && ST_Transform(bounds, 4326)
  ) t WHERE t.geom IS NOT NULL;
  RETURN COALESCE(mvt, ''::bytea);
END;
$$ LANGUAGE plpgsql STABLE STRICT PARALLEL SAFE;
CREATE FUNCTION "flow_provider".grant_consumer_roles() RETURNS void LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'openmapx_tiles_owner') THEN
    GRANT USAGE ON SCHEMA "flow_provider" TO openmapx_tiles_owner;
    GRANT SELECT (singleton, status, generation) ON "flow_provider"."road_graph_state" TO openmapx_tiles_owner;
    GRANT SELECT ON "flow_provider"."road_segment", "flow_provider"."segment_speed",
      "flow_provider"."segment_speed_publication", "flow_provider"."source",
      "flow_provider"."public_license_policy", "flow_provider"."instance_identity",
      "flow_provider"."instance_recovery" TO openmapx_tiles_owner;
    GRANT EXECUTE ON FUNCTION "flow_provider".segment_flow(integer, integer, integer, json),
      "flow_provider".segment_speeds_current(), "flow_provider".instance_is_held(),
      "flow_provider".this_database(), "flow_provider".flow_public_licenses(text[]),
      "flow_provider".flow_osm_credit()
      TO openmapx_tiles_owner;
  END IF;
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'openconditions_contributions') THEN
    GRANT USAGE ON SCHEMA "flow_provider" TO openconditions_contributions;
    GRANT SELECT ON "flow_provider"."__drizzle_migrations", "flow_provider"."source",
      "flow_provider"."feature", "flow_provider"."feature_component", "flow_provider"."offer",
      "flow_provider"."feature_canonical", "flow_provider"."observation",
      "flow_provider"."observation_descriptor", "flow_provider"."observation_rollup_progress", "flow_provider"."source_status",
      "flow_provider"."source_poll_attempt", "flow_provider"."event_publication",
      "flow_provider"."secrets_key_check", "flow_provider"."instance_identity",
      "flow_provider"."instance_recovery", "flow_provider"."federation_tombstone", "flow_provider"."source_authority",
      "flow_provider"."source_endpoint", "flow_provider"."source_evidence" TO openconditions_contributions;
    GRANT INSERT ON "flow_provider"."situation_revision" TO openconditions_contributions;
    GRANT SELECT, INSERT ON "flow_provider"."issuer_key", "flow_provider"."spent_token",
      "flow_provider"."report_evidence", "flow_provider"."sub_claim", "flow_provider"."contributor_receipt",
      "flow_provider"."federation_outbox" TO openconditions_contributions;
    GRANT SELECT, DELETE ON "flow_provider"."record_relation" TO openconditions_contributions;
    GRANT SELECT, INSERT, DELETE ON "flow_provider"."report_refusal", "flow_provider"."situation_effect"
      TO openconditions_contributions;
    GRANT SELECT, INSERT, UPDATE ON "flow_provider"."reporter", "flow_provider"."token_quota",
      "flow_provider"."situation", "flow_provider"."source_publication", "flow_provider"."binding_queue"
      TO openconditions_contributions;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "flow_provider"."block_list",
      "flow_provider"."observation_latest" TO openconditions_contributions;
  END IF;
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'openconditions_federation') THEN
    GRANT USAGE ON SCHEMA flow_provider TO openconditions_federation;
    GRANT SELECT ON flow_provider.__drizzle_migrations, flow_provider.instance_identity,
      flow_provider.secrets_key_check, flow_provider.archive_file, flow_provider.source,
      flow_provider.source_status, flow_provider.source_poll_attempt, flow_provider.observation_rollup_progress,
      flow_provider.event_publication, flow_provider.instance_recovery, flow_provider.source_endpoint,
      flow_provider.source_evidence TO openconditions_federation;
    GRANT INSERT (namespace, target) ON flow_provider.archive_withdrawal TO openconditions_federation;
    GRANT EXECUTE ON FUNCTION flow_provider.request_raw_purges(text[]) TO openconditions_federation;
    GRANT SELECT (source_id, role, active, include_cache) ON flow_provider.raw_purge
      TO openconditions_federation;
    GRANT SELECT, INSERT, DELETE, TRUNCATE ON flow_provider.federation_outbox,
      flow_provider.federation_erasure TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE, DELETE ON flow_provider.federation_journal, flow_provider.federation_blocklist TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE ON flow_provider.federation_instance_key,
      flow_provider.federation_peer_capabilities,
      flow_provider.federation_tombstone, flow_provider.source_authority, flow_provider.peer_history,
      flow_provider.federation_settings, flow_provider.federation_egress TO openconditions_federation;
    GRANT SELECT, INSERT, DELETE ON flow_provider.federation_peer_key, flow_provider.federation_nonce
      TO openconditions_federation;
    GRANT SELECT (source_id, review, blocked, generation), UPDATE (blocked, generation, updated_at) ON flow_provider.source_approval
      TO openconditions_federation;
    GRANT UPDATE (outcome, finished_at, error) ON flow_provider.source_poll_attempt
      TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE, DELETE ON flow_provider.federation_grant, flow_provider.peer_grant,
      flow_provider.peer_erasure, flow_provider.peer_member, flow_provider.peer_mark, flow_provider.peer_record, flow_provider.peer_series,
      flow_provider.peer_reading, flow_provider.peer_event, flow_provider.peer_event_gap
      TO openconditions_federation;
    GRANT SELECT ON flow_provider.situation_position_seq, flow_provider.feature_position_seq,
      flow_provider.offer_position_seq, flow_provider.observation_latest_series_id_seq
      TO openconditions_federation;
    GRANT SELECT, UPDATE ON flow_provider.situation, flow_provider.feature, flow_provider.offer
      TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE ON flow_provider.source_publication, flow_provider.binding_queue
      TO openconditions_federation;
    GRANT UPDATE (snapshot) ON flow_provider.situation_revision, flow_provider.feature_revision,
      flow_provider.offer_revision, flow_provider.federation_outbox TO openconditions_federation;
    GRANT SELECT, INSERT, DELETE ON flow_provider.situation_revision, flow_provider.feature_revision,
      flow_provider.offer_revision, flow_provider.record_relation, flow_provider.situation_effect,
      flow_provider.feature_canonical TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE, DELETE ON flow_provider.feature_component, flow_provider.feature_link,
      flow_provider.observation, flow_provider.observation_latest TO openconditions_federation;
    GRANT SELECT, INSERT ON flow_provider.contributor_receipt TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE (record_id), DELETE ON flow_provider.report_evidence TO openconditions_federation;
    GRANT SELECT (subject_id, subject_class), UPDATE (subject_id), DELETE ON flow_provider.sub_claim
      TO openconditions_federation;
    GRANT SELECT (key_id, reputation_alpha, reputation_beta, corroborated_count),
      UPDATE (reputation_alpha, reputation_beta, corroborated_count) ON flow_provider.reporter
      TO openconditions_federation;
    GRANT SELECT, UPDATE, DELETE ON flow_provider.derivation_gate TO openconditions_federation;
    GRANT SELECT, DELETE ON flow_provider.observation_descriptor, flow_provider.observation_rollup_hourly,
      flow_provider.observation_rollup_daily, flow_provider.observation_revision,
      flow_provider.record_binding, flow_provider.record_segment, flow_provider.sensor_segment,
      flow_provider.sensor_match_failure, flow_provider.sensor_baseline, flow_provider.segment_observation,
      flow_provider.segment_speed, flow_provider.segment_profile, flow_provider.travel_time_binding,
      flow_provider.travel_time_speed TO openconditions_federation;
    GRANT DELETE ON flow_provider.archive_file, flow_provider.federation_tombstone,
      flow_provider.binding_queue TO openconditions_federation;
    GRANT SELECT, INSERT (id, revision, restricted_revision),
      UPDATE (revision, restricted_revision, updated_at) ON flow_provider.instance_state
      TO openconditions_federation;
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION "flow_provider".grant_consumer_roles() FROM PUBLIC;
