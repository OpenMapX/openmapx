import { z } from "zod";
import { readCapabilityDocument } from "../../capability-read.js";

/** The capability whose provider serves the documents below. */
export const ROAD_CONDITIONS_CAPABILITY = "road-conditions-feed";

/**
 * Size limits per document. The speed CSV is ~40 bytes per covered way
 * direction, so 32 MiB is several hundred thousand rows, well past every
 * country's spine. A predicted profile carries 168 hourly speeds, about 1 KiB
 * of JSON; the multi-country feed serves roughly 13,000 profiles (about 13 MiB),
 * so 64 MiB leaves room for the feed to grow fourfold.
 *
 * A conditions row is one bound effect of a road situation. The rows of the
 * contract fixtures are 2 to 3 KiB, and a national feed binds a few hundred
 * closures (the Autobahn feed about 180), so 10,000 rows is fifty times the
 * largest feed; 32 MiB holds 10,000 of the largest contract rows. Parsing JSON
 * costs about twenty times its size in heap, so the byte limit is what bounds
 * a parse, and the row cap is checked on the text before it is parsed.
 */
export const SPEED_CSV_MAX_BYTES = 32 * 1024 * 1024;
export const CONDITIONS_JSON_MAX_BYTES = 32 * 1024 * 1024;
export const PROFILES_JSON_MAX_BYTES = 64 * 1024 * 1024;
export const CONDITIONS_MAX_ROWS = 10_000;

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

export const SPEED_CSV_HEADER = "way_id,dir,current_kph,free_flow_kph,los";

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

/**
 * The number of elements of the top-level `key` array, counted on the text
 * without parsing it; stops counting once `limit` is passed. Strings are
 * skipped with their escapes, so a comma or bracket inside one never counts.
 * Of a duplicated key the largest array counts.
 */
export function topLevelArrayLength(text: string, key: string, limit: number): number {
  let depth = 0;
  let lastString: string | null = null;
  let currentKey: string | null = null;
  let counting = false;
  let count = 0;
  let largest = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x22) {
      const start = i + 1;
      let escaped = false;
      for (i = start; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c === 0x5c) {
          escaped = true;
          i++;
        } else if (c === 0x22) break;
      }
      if (depth === 1) {
        const raw = text.slice(start, i);
        lastString = escaped ? safeUnescape(raw) : raw;
      }
      if (counting && depth === 2 && count === 0) count = 1;
      continue;
    }
    if (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09) continue;
    if (code === 0x3a) {
      if (depth === 1) currentKey = lastString;
      continue;
    }
    if (counting && depth === 2 && count === 0 && code !== 0x5d) count = 1;
    if (code === 0x7b || code === 0x5b) {
      depth += 1;
      if (depth === 2 && code === 0x5b && currentKey === key) {
        counting = true;
        count = 0;
      }
    } else if (code === 0x7d || code === 0x5d) {
      if (depth === 2 && counting) {
        counting = false;
        largest = Math.max(largest, count);
      }
      depth -= 1;
      if (depth === 1) currentKey = null;
    } else if (code === 0x2c) {
      if (depth === 1) currentKey = null;
      else if (counting && depth === 2) {
        count += 1;
        if (count > limit) return count;
      }
    }
  }
  return Math.max(largest, counting ? count : 0);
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
    return (end === -1 ? text : text.slice(0, end)).replace(/\r$/, "").trim() === SPEED_CSV_HEADER;
  },
  { message: `the first line is not "${SPEED_CSV_HEADER}"` },
);

export interface ConditionsDocument {
  schema_version: 2;
  complete: true;
  resolver_version?: string | null;
  conditions: unknown[];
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
    !Array.isArray(document.conditions)
  ) {
    ctx.addIssue({ code: "custom", message: "not a complete schema version 2 snapshot" });
    return z.NEVER;
  }
  if (document.conditions.length > CONDITIONS_MAX_ROWS) {
    ctx.addIssue({
      code: "custom",
      message: `more than ${CONDITIONS_MAX_ROWS} conditions`,
      path: ["conditions"],
    });
    return z.NEVER;
  }
  return document as ConditionsDocument;
});

/** `/segments/profiles.json`. A profile with other than 168 hours is counted and skipped by the bake. */
export const profilesDocumentSchema = z.array(
  z.object({
    way_id: z.string().regex(/^[0-9]{1,20}$/),
    dir: z.enum(["f", "b"]),
    free_flow_kph: z.number().finite(),
    constrained_kph: z.number().finite(),
    hourly: z.array(z.number().finite().nullable()).max(1_000),
  }),
);

interface FeedRead {
  url: string;
  token?: string;
  timeoutMs: number;
}

export async function readSpeedCsv({ url, token, timeoutMs }: FeedRead): Promise<string> {
  const { text } = await withFeedReadSlot(() =>
    readCapabilityDocument({
      capability: ROAD_CONDITIONS_CAPABILITY,
      endpoint: url,
      path: "/segments/speed.csv",
      label: "speed feed",
      token,
      maxBytes: SPEED_CSV_MAX_BYTES,
      timeoutMs,
      format: "text",
      schema: speedCsvSchema,
    }),
  );
  return text;
}

/** The conditions document, parsed once, with its envelope and row count checked. */
export async function readConditionsDocument({
  url,
  token,
  timeoutMs,
}: FeedRead): Promise<ConditionsDocument> {
  const { document } = await withFeedReadSlot(() =>
    readCapabilityDocument({
      capability: ROAD_CONDITIONS_CAPABILITY,
      endpoint: url,
      path: "/segments/conditions.json",
      label: "conditions feed",
      token,
      maxBytes: CONDITIONS_JSON_MAX_BYTES,
      timeoutMs,
      format: "json",
      precheck: (text) =>
        topLevelArrayLength(text, "conditions", CONDITIONS_MAX_ROWS) > CONDITIONS_MAX_ROWS
          ? `has more than ${CONDITIONS_MAX_ROWS} conditions`
          : null,
      schema: conditionsDocumentSchema,
    }),
  );
  return document;
}

export async function readProfiles({
  url,
  token,
  timeoutMs,
}: FeedRead): Promise<z.infer<typeof profilesDocumentSchema>> {
  const { document } = await withFeedReadSlot(() =>
    readCapabilityDocument({
      capability: ROAD_CONDITIONS_CAPABILITY,
      endpoint: url,
      path: "/segments/profiles.json",
      label: "profiles feed",
      token,
      maxBytes: PROFILES_JSON_MAX_BYTES,
      timeoutMs,
      format: "json",
      schema: profilesDocumentSchema,
    }),
  );
  return document;
}
