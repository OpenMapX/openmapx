import { z } from "zod";
import { CapabilityReadError, readCapabilityDocument } from "../../capability-read.js";

/** The capability whose provider serves the documents below. */
export const ROAD_CONDITIONS_CAPABILITY = "road-conditions-feed";

/**
 * Size limits per document. Partial speed rows also carry the clipped path.
 * Limit expanded coordinates in the row parser as well as bytes here.
 * Each profile carries 168 hourly speeds. Credits and clipped geometry
 * can put a feed of 13,000 profiles above 20 MiB.
 *
 * A conditions row is one bound effect of a road situation. The rows of the
 * contract fixtures are 2 to 3 KiB, and a national feed binds a few hundred
 * closures (the Autobahn feed about 180), so 10,000 rows is fifty times the
 * largest feed; 32 MiB holds 10,000 of the largest contract rows. 65,536
 * profiles of about 1 KiB fill the profiles limit, five times today's feed.
 *
 * Parsing JSON made of empty objects costs about twenty times its size in
 * heap, and an object of unique field names about thirty times, so the byte
 * limit alone does not bound a parse. Many small objects of distinct field
 * names cost far more: each new name gives V8 another hidden class and
 * descriptor array (a quarter of a million objects of eight new names each
 * took 461 to 830 MiB). The text is checked before it is parsed instead: the
 * row count and, in the whole document, the number of objects and arrays, of
 * object fields, for a snapshot of distinct field names and, for profiles, of
 * array values. Fields the reader does not use pass within those counts, so a
 * publisher can add one. A contract row holds about 30 objects and arrays and
 * at most 111 fields, a geometry point one array per 20 bytes, so 1,000,000 and
 * 2,000,000 leave room for every legitimate snapshot; the field names come from
 * the contract's fixed vocabulary, 103 across its fixtures, so 4,096 names is
 * forty times that. A profile has 168 hourly speeds and may also carry a clipped line
 * and contributor receipts. What a parse can then cost is bounded by those counts
 * and the byte limit.
 *
 * Measured on Node 24, the costliest documents that pass the text check
 * grow the heap by 196 MiB (a snapshot of a million objects of two fields drawn
 * from 4,096 names, accepted), 178 MiB (a million empty objects and 15 million
 * numbers, accepted), 173 MiB (profiles of 1,000 hours of `null` and `0.5` up
 * to the value cap, accepted) and 264 MiB (a profiles document of eleven
 * million unique short strings, refused by the schema after the parse). The
 * bound below is what a read stays under, so the reads allowed in flight at
 * once stay under twice that.
 */
export const SPEED_CSV_MAX_BYTES = 32 * 1024 * 1024;
export const CONDITIONS_JSON_MAX_BYTES = 32 * 1024 * 1024;
export const PROFILES_JSON_MAX_BYTES = 64 * 1024 * 1024;
export const CONDITIONS_MAX_ROWS = 10_000;
export const CONDITIONS_MAX_CONTAINERS = 1_000_000;
export const CONDITIONS_MAX_MEMBERS = 2_000_000;
export const CONDITIONS_MAX_FIELD_NAMES = 4_096;
export const PROFILES_MAX_ROWS = 65_536;
/** Each clipped line adds one array per vertex, in addition to source receipts. */
export const PROFILES_MAX_CONTAINERS = 1_000_000;
/** Eight profile fields plus room for two contributor receipts. The byte,
 * distinct-name, container and value limits apply independently. */
export const PROFILES_MAX_MEMBERS = 40 * PROFILES_MAX_ROWS;
/** Each profile in the list, and its 168 hourly speeds. */
export const PROFILES_MAX_ARRAY_VALUES = PROFILES_MAX_ROWS * (1 + 168);
export const FEED_READ_MAX_HEAP_BYTES = 384 * 1024 * 1024;

/**
 * Per-row bounds `parseConditionsDocument` enforces. A span is one directed
 * way, and a closure longer than 1,000 ways is a whole motorway; a span's
 * geometry is the cut piece of one way.
 */
export const CONDITIONS_MAX_SPANS = 1_000;
export const CONDITION_SPAN_MAX_POINTS = 10_000;
export const CONDITION_STRING_MAX_LENGTH = 1_024;

/**
 * The live cycle, the covered-ways refresh and the predicted bake read these
 * documents on their own schedules. Each read holds its body and its parse in
 * memory, so at most this many run at once and the rest wait their turn.
 */
export const FEED_READS_IN_FLIGHT = 2;

export const SPEED_CSV_HEADER =
  "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape";

export const SPEED_DEADLINE_HEADER = `${SPEED_CSV_HEADER},valid_until_ms,speed_sites`;
export const SPEED_COVERAGE_HEADER = `${SPEED_CSV_HEADER},speed_sites`;

let readsInFlight = 0;
const waitingReads: Array<() => void> = [];

async function withFeedReadSlot<T>(read: () => Promise<T>): Promise<T> {
  if (readsInFlight >= FEED_READS_IN_FLIGHT)
    await new Promise<void>((resolve) => waitingReads.push(resolve));
  else readsInFlight += 1;
  try {
    return await read();
  } finally {
    const next = waitingReads.shift();
    if (next) next();
    else readsInFlight -= 1;
  }
}

interface DocumentShape {
  /** Where the rows are: the top-level array, or the array under this top-level field. */
  rows: { topLevel: true } | { field: string };
  /** What a row is, in the refusal. */
  rowLabel: string;
  maxRows: number;
  /** Objects and arrays in the whole document, the top level included. */
  maxContainers: number;
  /** Fields of all objects in the whole document. */
  maxMembers: number;
  /** Values of all arrays in the whole document; unlimited when absent. */
  maxArrayValues?: number;
  /** Distinct field names in the whole document; unlimited when absent. */
  maxFieldNames?: number;
}

/**
 * Why the text of a JSON document exceeds `shape`, or null; read once,
 * without parsing it. Strings are skipped with their escapes, so a comma,
 * bracket or colon inside one never counts. Of a duplicated field each array
 * counts on its own. Malformed JSON is left to the parse.
 */
export function documentShapeProblem(text: string, shape: DocumentShape): string | null {
  const rowsAtTop = "topLevel" in shape.rows;
  const rowDepth = rowsAtTop ? 1 : 2;
  let depth = 0;
  let topIsObject = false;
  let lastString: string | null = null;
  let currentField: string | null = null;
  let containers = 0;
  let members = 0;
  let arrayValues = 0;
  // Per open container, whether it is an array; and whether the array just
  // opened has yet to show its first value.
  const arrays: boolean[] = [];
  let firstValuePending = false;
  const tooManyArrayValues = () =>
    shape.maxArrayValues !== undefined && ++arrayValues > shape.maxArrayValues;
  const arrayValuesProblem = `has more than ${shape.maxArrayValues} array values`;
  let counting = false;
  let rows = 0;
  // Names as written: an escaped spelling of a name counts on its own.
  const fieldNames = shape.maxFieldNames === undefined ? null : new Set<string>();
  let stringStart = 0;
  let stringEnd = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x22) {
      if (firstValuePending) {
        firstValuePending = false;
        if (tooManyArrayValues()) return arrayValuesProblem;
      }
      const start = i + 1;
      let escaped = false;
      for (i = start; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c === 0x5c) {
          escaped = true;
          i++;
        } else if (c === 0x22) break;
      }
      stringStart = start;
      stringEnd = i;
      if (depth === 1 && topIsObject) {
        const raw = text.slice(start, i);
        lastString = escaped ? safeUnescape(raw) : raw;
      }
      if (counting && depth === rowDepth && rows === 0) rows = 1;
      continue;
    }
    if (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09) continue;
    if (firstValuePending) {
      firstValuePending = false;
      if (code !== 0x5d && tooManyArrayValues()) return arrayValuesProblem;
    }
    if (code === 0x3a) {
      members += 1;
      if (members > shape.maxMembers) return `has more than ${shape.maxMembers} object fields`;
      if (fieldNames) {
        fieldNames.add(text.slice(stringStart, stringEnd));
        if (fieldNames.size > (shape.maxFieldNames as number))
          return `has more than ${shape.maxFieldNames} distinct field names`;
      }
      if (depth === 1 && topIsObject) currentField = lastString;
      continue;
    }
    if (counting && depth === rowDepth && rows === 0 && code !== 0x5d) rows = 1;
    if (code === 0x7b || code === 0x5b) {
      containers += 1;
      if (containers > shape.maxContainers)
        return `has more than ${shape.maxContainers} objects and arrays`;
      if (depth === 0) topIsObject = code === 0x7b;
      depth += 1;
      arrays.push(code === 0x5b);
      firstValuePending = code === 0x5b;
      if (
        code === 0x5b &&
        depth === rowDepth &&
        (rowsAtTop || (depth === 2 && currentField === (shape.rows as { field: string }).field))
      ) {
        counting = true;
        rows = 0;
      }
    } else if (code === 0x7d || code === 0x5d) {
      if (depth === rowDepth && counting) counting = false;
      depth -= 1;
      arrays.pop();
      if (depth === 1) currentField = null;
    } else if (code === 0x2c) {
      if (arrays.at(-1) && tooManyArrayValues()) return arrayValuesProblem;
      if (depth === 1 && topIsObject) currentField = null;
      else if (counting && depth === rowDepth) {
        rows += 1;
        if (rows > shape.maxRows) return `has more than ${shape.maxRows} ${shape.rowLabel}`;
      }
    }
  }
  return null;
}

function safeUnescape(raw: string): string | null {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return null;
  }
}

/**
 * The header is the shape. Rows stay lenient: the writer counts a malformed
 * row towards its match-rate denominator, which is itself a signal.
 */
export const speedCsvSchema = z.string().refine(
  (text) => {
    const end = text.indexOf("\n");
    const header = (end === -1 ? text : text.slice(0, end)).trim();
    return (
      header === SPEED_CSV_HEADER ||
      header === SPEED_COVERAGE_HEADER ||
      header === SPEED_DEADLINE_HEADER
    );
  },
  {
    message: `expected "${SPEED_CSV_HEADER}" or "${SPEED_COVERAGE_HEADER}" or "${SPEED_DEADLINE_HEADER}"`,
  },
);

export interface ConditionsDocument {
  schema_version: 2;
  complete: true;
  resolver_version?: string | null;
  conditions: unknown[];
  scheduled_closures?: unknown[];
}

/**
 * The envelope of `/segments/conditions.json`, checked on the parsed value
 * without copying it. Every row is checked in full by
 * `parseConditionsDocument` before the live writer uses it.
 */
export const conditionsDocumentSchema = z.unknown().transform((value, ctx) => {
  const document = value as Partial<Record<keyof ConditionsDocument, unknown>> | null;
  if (
    !document ||
    typeof document !== "object" ||
    Array.isArray(document) ||
    document.schema_version !== 2 ||
    document.complete !== true ||
    (document.resolver_version != null && typeof document.resolver_version !== "string") ||
    (document.scheduled_closures !== undefined && !Array.isArray(document.scheduled_closures)) ||
    !Array.isArray(document.conditions)
  ) {
    ctx.addIssue({ code: "custom", message: "not a complete schema version 2 snapshot" });
    return z.NEVER;
  }
  if (
    document.conditions.length +
      (Array.isArray(document.scheduled_closures) ? document.scheduled_closures.length : 0) >
    CONDITIONS_MAX_ROWS
  ) {
    ctx.addIssue({
      code: "custom",
      message: `more than ${CONDITIONS_MAX_ROWS} conditions`,
      path: ["conditions"],
    });
    return z.NEVER;
  }
  return document as ConditionsDocument;
});

export type PredictedProfile = {
  way_id: string;
  dir: "f" | "b";
  free_flow_kph: number;
  constrained_kph: number;
  hourly: Array<number | null>;
} & (
  | { from_fraction?: never; to_fraction?: never; geometry?: never }
  | { from_fraction: number; to_fraction: number; geometry: [number, number][] }
);

function validProfileExtent(row: Record<string, unknown>): boolean {
  const { from_fraction: from, to_fraction: to, geometry } = row;
  if (!("from_fraction" in row || "to_fraction" in row || "geometry" in row)) return true;
  return (
    typeof from === "number" &&
    typeof to === "number" &&
    0 <= from &&
    from < to &&
    to <= 1 &&
    (from > 0 || to < 1) &&
    Array.isArray(geometry) &&
    geometry.length >= 2 &&
    geometry.length <= 2048 &&
    geometry.every(
      (p) =>
        Array.isArray(p) &&
        p.length === 2 &&
        typeof p[0] === "number" &&
        Math.abs(p[0]) <= 180 &&
        typeof p[1] === "number" &&
        Math.abs(p[1]) <= 90,
    )
  );
}

function isPredictedProfile(value: unknown): value is PredictedProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    validProfileExtent(row) &&
    typeof row.way_id === "string" &&
    /^[0-9]{1,20}$/.test(row.way_id) &&
    (row.dir === "f" || row.dir === "b") &&
    Number.isFinite(row.free_flow_kph) &&
    Number.isFinite(row.constrained_kph) &&
    Array.isArray(row.hourly) &&
    row.hourly.length <= 1_000 &&
    row.hourly.every((speed) => speed === null || Number.isFinite(speed))
  );
}

/**
 * `/segments/profiles.json`, checked on the parsed value row by row without
 * copying it; the first malformed row is named. A profile with other than
 * 168 hours is counted and skipped by the bake.
 */
export const profilesDocumentSchema = z.unknown().transform((value, ctx) => {
  if (!Array.isArray(value)) {
    ctx.addIssue({ code: "custom", message: "not a list of predicted profiles" });
    return z.NEVER;
  }
  const bad = value.findIndex((row) => !isPredictedProfile(row));
  if (bad !== -1) {
    ctx.addIssue({ code: "custom", message: "not a predicted profile", path: [bad] });
    return z.NEVER;
  }
  return value as PredictedProfile[];
});

interface FeedRead {
  url: string;
  token?: string;
  timeoutMs: number;
}

// Count before collecting. Even a small body made entirely of newlines
// would expand into millions of entries with an unbounded split.
const speedWaysSchema = z.string().transform((text, ctx) => {
  const maxWays = 250_000;
  const lines = text.trimEnd().split(/\r?\n/, maxWays + 2);
  const ways = new Set<number>();
  if (lines[0] === "way_id" && lines.length <= maxWays + 1) {
    for (let i = 1; i < lines.length; i++) {
      const field = lines[i] ?? "";
      if (!/^[1-9]\d{0,15}$/.test(field) || !Number.isSafeInteger(Number(field))) {
        ctx.addIssue({ code: "custom", message: "invalid OSM way id" });
        return z.NEVER;
      }
      ways.add(Number(field));
    }
    return ways;
  }
  ctx.addIssue({ code: "custom", message: "invalid or oversized way inventory" });
  return z.NEVER;
});

export async function readSpeedWays({ url, token, timeoutMs }: FeedRead): Promise<Set<number>> {
  const { document } = await withFeedReadSlot(() =>
    readCapabilityDocument({
      capability: ROAD_CONDITIONS_CAPABILITY,
      endpoint: url,
      path: "/segments/speed-ways.csv",
      label: "speed way inventory",
      token,
      maxBytes: 5 * 1024 * 1024,
      timeoutMs,
      format: "text",
      schema: speedWaysSchema,
    }),
  );
  return document;
}

async function readOptionalQuery<T>(
  path: `/${string}`,
  query: "coverage=1" | "scheduled=1" | undefined,
  timeoutMs: number,
  read: (path: `/${string}`, budget: number) => Promise<T>,
): Promise<T> {
  if (!query) return read(path, timeoutMs);
  // Strict providers can reject an unknown query or route. Retry only
  // those responses, on the same origin and within the original budget.
  const deadline = performance.now() + timeoutMs;
  try {
    return await read(`${path}?${query}`, timeoutMs);
  } catch (error) {
    const remaining = Math.floor(deadline - performance.now());
    if (
      !(error instanceof CapabilityReadError) ||
      (error.status !== 400 && error.status !== 404 && error.status !== 422) ||
      remaining <= 0
    )
      throw error;
    return read(path, remaining);
  }
}

export async function readSpeedCsv({
  url,
  token,
  timeoutMs,
  coverage,
}: FeedRead & { coverage?: boolean }): Promise<string> {
  const { text } = await withFeedReadSlot(async () => {
    const read = (path: `/${string}`, budget: number) =>
      readCapabilityDocument({
        capability: ROAD_CONDITIONS_CAPABILITY,
        endpoint: url,
        path,
        label: "speed feed",
        token,
        maxBytes: SPEED_CSV_MAX_BYTES,
        timeoutMs: budget,
        format: "text",
        schema: speedCsvSchema,
      });
    return readOptionalQuery(
      "/segments/speed.csv",
      coverage ? "coverage=1" : undefined,
      timeoutMs,
      read,
    );
  });
  return text;
}

/** The conditions document, parsed once, with its envelope and row count checked. */
export async function readConditionsDocument({
  url,
  token,
  timeoutMs,
  scheduled,
}: FeedRead & { scheduled?: boolean }): Promise<ConditionsDocument> {
  const { document } = await withFeedReadSlot(() =>
    readOptionalQuery(
      "/segments/conditions.json",
      scheduled ? "scheduled=1" : undefined,
      timeoutMs,
      (path, budget) =>
        readCapabilityDocument({
          capability: ROAD_CONDITIONS_CAPABILITY,
          endpoint: url,
          path,
          label: "conditions feed",
          token,
          maxBytes: CONDITIONS_JSON_MAX_BYTES,
          timeoutMs: budget,
          format: "json",
          precheck: (text) =>
            documentShapeProblem(text, {
              rows: { field: "conditions" },
              rowLabel: "conditions",
              maxRows: CONDITIONS_MAX_ROWS,
              maxContainers: CONDITIONS_MAX_CONTAINERS,
              maxMembers: CONDITIONS_MAX_MEMBERS,
              maxFieldNames: CONDITIONS_MAX_FIELD_NAMES,
            }),
          schema: conditionsDocumentSchema,
        }),
    ),
  );
  return document;
}

/** The profiles document, parsed once, with its row count and size checked on the text. */
export async function readProfiles({
  url,
  token,
  timeoutMs,
  coverage,
}: FeedRead & { coverage?: boolean }): Promise<PredictedProfile[]> {
  const { document } = await withFeedReadSlot(() =>
    readOptionalQuery(
      "/segments/profiles.json",
      coverage ? "coverage=1" : undefined,
      timeoutMs,
      (path, budget) =>
        readCapabilityDocument({
          capability: ROAD_CONDITIONS_CAPABILITY,
          endpoint: url,
          path,
          label: "profiles feed",
          token,
          maxBytes: PROFILES_JSON_MAX_BYTES,
          timeoutMs: budget,
          format: "json",
          precheck: (text) =>
            documentShapeProblem(text, {
              rows: { topLevel: true },
              rowLabel: "profiles",
              maxRows: PROFILES_MAX_ROWS,
              maxContainers: PROFILES_MAX_CONTAINERS,
              maxFieldNames: CONDITIONS_MAX_FIELD_NAMES,
              maxMembers: PROFILES_MAX_MEMBERS,
              maxArrayValues: PROFILES_MAX_ARRAY_VALUES,
            }),
          schema: profilesDocumentSchema,
        }),
    ),
  );
  return document;
}
