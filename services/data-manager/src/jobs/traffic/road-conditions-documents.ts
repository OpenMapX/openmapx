import { z } from "zod";
import { readCapabilityDocument } from "../../capability-read.js";

/** The capability whose provider serves the documents below. */
export const ROAD_CONDITIONS_CAPABILITY = "road-conditions-feed";

/**
 * Size limits per document. The live feeds keep the 32 MiB bound the speed
 * and conditions reads already had: the speed CSV is ~40 bytes per covered way
 * direction, so 32 MiB is several hundred thousand rows, well past every
 * country's spine. A predicted profile carries 168 hourly speeds, about 1 KiB
 * of JSON; the multi-country feed serves roughly 13,000 profiles (about 13 MiB),
 * so 64 MiB leaves room for the feed to grow fourfold.
 */
export const SPEED_CSV_MAX_BYTES = 32 * 1024 * 1024;
export const CONDITIONS_JSON_MAX_BYTES = 32 * 1024 * 1024;
export const PROFILES_JSON_MAX_BYTES = 64 * 1024 * 1024;

export const SPEED_CSV_HEADER = "way_id,dir,current_kph,free_flow_kph,los";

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

/**
 * The envelope of `/segments/conditions.json`. Every row is checked in full by
 * `parseConditionsJson` before the live writer uses it.
 */
export const conditionsDocumentSchema = z.object({
  schema_version: z.literal(2),
  complete: z.literal(true),
  resolver_version: z.string().nullable().optional(),
  conditions: z.array(z.record(z.string(), z.unknown())),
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
  const { text } = await readCapabilityDocument({
    capability: ROAD_CONDITIONS_CAPABILITY,
    endpoint: url,
    path: "/segments/speed.csv",
    label: "speed feed",
    token,
    maxBytes: SPEED_CSV_MAX_BYTES,
    timeoutMs,
    format: "text",
    schema: speedCsvSchema,
  });
  return text;
}

/** The conditions document as text, once its envelope is valid. */
export async function readConditionsJson({ url, token, timeoutMs }: FeedRead): Promise<string> {
  const { text } = await readCapabilityDocument({
    capability: ROAD_CONDITIONS_CAPABILITY,
    endpoint: url,
    path: "/segments/conditions.json",
    label: "conditions feed",
    token,
    maxBytes: CONDITIONS_JSON_MAX_BYTES,
    timeoutMs,
    format: "json",
    schema: conditionsDocumentSchema,
  });
  return text;
}

export async function readProfiles({
  url,
  token,
  timeoutMs,
}: FeedRead): Promise<z.infer<typeof profilesDocumentSchema>> {
  const { document } = await readCapabilityDocument({
    capability: ROAD_CONDITIONS_CAPABILITY,
    endpoint: url,
    path: "/segments/profiles.json",
    label: "profiles feed",
    token,
    maxBytes: PROFILES_JSON_MAX_BYTES,
    timeoutMs,
    format: "json",
    schema: profilesDocumentSchema,
  });
  return document;
}
