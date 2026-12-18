import { existsSync, readdirSync, statfsSync, statSync } from "node:fs";
import { join } from "node:path";
import { readHostStatus } from "@openmapx/core/build-artifacts";
import type postgres from "postgres";
import { assertValidOvertureSchema } from "./schema.js";

const GIB = 1024 ** 3;
const DEFAULT_RESERVE_BYTES = 5 * GIB;
const DEFAULT_FIRST_PULL_BYTES = 2 * GIB;
const DEFAULT_INGEST_BYTES_PER_ROW = 4 * 1024;

function positiveBytesFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer byte count`);
  }
  return parsed;
}

export function freeBytesAt(path: string): number {
  const fs = statfsSync(path);
  return fs.bavail * fs.bsize;
}

export function assertOvertureDiskCapacity(input: {
  stage: string;
  workingBytes: number;
  freeBytes: number;
}): void {
  const reserveBytes = positiveBytesFromEnv("OVERTURE_DISK_RESERVE_BYTES", DEFAULT_RESERVE_BYTES);
  const requiredBytes = Math.ceil(input.workingBytes) + reserveBytes;
  if (input.freeBytes < requiredBytes) {
    throw new Error(
      `Insufficient disk for Overture ${input.stage}: ${input.freeBytes} bytes free, ` +
        `${requiredBytes} required (${Math.ceil(input.workingBytes)} working + ` +
        `${reserveBytes} safety reserve). Free space or increase storage before retrying.`,
    );
  }
}

/** Never budget an ingestion against a missing or stale capacity measurement. */
export async function freeBytesInPostgresContainer(): Promise<number> {
  const capacity = readHostStatus("/app/infra/docker")?.postgres;
  if (!capacity)
    throw Error(
      "PostGIS capacity unavailable. Check the host timer for openmapx services recover-due.",
    );
  return capacity.availableBytes;
}

export async function postgresOvertureSchemaBytes(
  sql: postgres.Sql,
  schema: string,
): Promise<number> {
  assertValidOvertureSchema(schema);
  const [row] = await sql.unsafe<{ bytes: string }[]>(
    `SELECT COALESCE(SUM(pg_total_relation_size(c.oid)), 0)::TEXT AS bytes
     FROM pg_class AS c
     JOIN pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relkind IN ('r', 'm')`,
    [schema],
  );
  const bytes = Number(row?.bytes ?? 0);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error(`Invalid PostgreSQL size reported for schema ${schema}`);
  }
  return bytes;
}

export async function postgresFreeBytes(): Promise<number> {
  return freeBytesInPostgresContainer();
}

export async function assertOverturePostgresCapacity(input: {
  sql: postgres.Sql;
  schema: string;
  stage: string;
  workingBytes: (schemaBytes: number) => number;
}): Promise<void> {
  const schemaBytes = await postgresOvertureSchemaBytes(input.sql, input.schema);
  assertOvertureDiskCapacity({
    stage: input.stage,
    workingBytes: input.workingBytes(schemaBytes),
    freeBytes: await postgresFreeBytes(),
  });
}

/**
 * Uses the largest previous regional snapshot as the best local predictor.
 * A first import falls back to a configurable conservative allowance.
 */
export function estimateOverturePullBytes(dataDir: string, regionSlug: string): number {
  const root = join(dataDir, "overture");
  let previousBytes = 0;
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}\.\d+$/.test(entry.name)) continue;
      const candidate = join(root, entry.name, `${regionSlug}.parquet`);
      if (existsSync(candidate)) previousBytes = Math.max(previousBytes, statSync(candidate).size);
    }
  }
  const firstPullBytes = positiveBytesFromEnv(
    "OVERTURE_FIRST_PULL_ESTIMATE_BYTES",
    DEFAULT_FIRST_PULL_BYTES,
  );
  return Math.ceil(Math.max(firstPullBytes, previousBytes * 1.5));
}

/**
 * Admission allowance for staging tables, post-load indexes, WAL, and temporary
 * sort headroom, sized from the exact pull-contract row count rather than
 * compressed Parquet byte size.
 */
export function estimateOvertureIngestBytes(rowCount: number, activeSchemaBytes: number): number {
  const bytesPerRow = positiveBytesFromEnv(
    "OVERTURE_INGEST_BYTES_PER_ROW",
    DEFAULT_INGEST_BYTES_PER_ROW,
  );
  return Math.ceil(Math.max(4 * GIB, rowCount * bytesPerRow, activeSchemaBytes * 1.5));
}

/** Candidate/component/link workspaces are bounded separately from ingest. */
export function estimateOvertureConflationBytes(placeSchemaBytes: number): number {
  return Math.ceil(Math.max(2 * GIB, placeSchemaBytes * 0.75));
}
