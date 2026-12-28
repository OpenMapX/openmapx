import { z } from "zod";
import { type MapLink, parseMapLink, readPlaceText } from "../deep-links/mapLink";
import { MAP_INTENT_PARAMS, MAP_LINK_PARAMS } from "../deep-links/mapLinkParams";
import { parseSharedTravelPlan, type TravelPlanParseResult } from "../travel-plans";
import { coordinateId } from "../types/placeIds";

export const MAX_INTAKE_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_INTAKE_TEXT_BYTES = 8192;
export const MAX_INTAKE_TEXT_LENGTH = 4096;
export const MAX_INTAKE_ITEMS = 8;
export const MAX_INTAKE_INBOX_BYTES = 20 * 1024 * 1024;
export const MAX_INTAKE_FILES_PER_SHARE = 5;
export const INTAKE_TTL_MS = 24 * 60 * 60 * 1000;
export const INTAKE_CHUNK_BYTES = 24576;
export const INTAKE_ERROR_CODES = [
  "unsupported",
  "too-large",
  "too-many",
  "inbox-full",
  "unreadable",
  "expired",
  "unavailable",
  "invalid-data",
] as const;
export const intakeIdSchema = z.string().uuid();
const header = {
  id: intakeIdSchema,
  createdAtMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  name: z.string().max(128),
};
export const intakeItemSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...header,
      kind: z.literal("file"),
      byteLength: z.number().int().min(1).max(MAX_INTAKE_FILE_BYTES),
      format: z.enum(["gpx", "geojson", "kml"]),
    })
    .strict(),
  z
    .object({
      ...header,
      kind: z.literal("text"),
      byteLength: z.number().int().min(1).max(MAX_INTAKE_TEXT_BYTES),
    })
    .strict(),
  z
    .object({
      ...header,
      kind: z.literal("error"),
      byteLength: z.literal(0),
      errorCode: z.enum(INTAKE_ERROR_CODES),
    })
    .strict(),
]);
export type IntakeItem = z.infer<typeof intakeItemSchema>;
export type IntakeErrorCode = (typeof INTAKE_ERROR_CODES)[number];
export const intakeChunkSchema = z
  .object({
    id: intakeIdSchema,
    offset: z.number().int().nonnegative().max(MAX_INTAKE_FILE_BYTES),
    data: z
      .string()
      .max(32768)
      .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
    byteLength: z.number().int().min(0).max(INTAKE_CHUNK_BYTES),
    eof: z.boolean(),
  })
  .strict();
export type IntakeChunk = z.infer<typeof intakeChunkSchema>;
export type SharedTextIntent =
  | Exclude<TravelPlanParseResult, { kind: "unrecognized" }>
  | { kind: "map"; query: string; summary: string }
  | { kind: "unsupported"; reason: "unsupported" | "too-large" };
interface Config {
  webOrigin: string;
  /** The native app's own link scheme. */
  scheme?: string;
}

function queryIntent(params: URLSearchParams, summary: string): SharedTextIntent {
  const query = `?${params.toString()}`;
  return query.length <= 2048
    ? { kind: "map", query, summary }
    : { kind: "unsupported", reason: "too-large" };
}
function search(text: string): SharedTextIntent {
  return queryIntent(new URLSearchParams({ [MAP_INTENT_PARAMS.query]: text }), text);
}
/** Opens the position a text or link holds, or searches for the name it only mentions. */
function placeIntent({ lngLat, name }: MapLink): SharedTextIntent {
  if (!lngLat) return name ? search(name) : { kind: "unsupported", reason: "unsupported" };
  const [lng, lat] = lngLat;
  const coords = `${lat},${lng}`;
  const label = name || coords;
  return queryIntent(
    new URLSearchParams({
      [MAP_LINK_PARAMS.camera]: `${coords},16,0,0`,
      [MAP_LINK_PARAMS.panel]: "place",
      [MAP_LINK_PARAMS.place]: `coordinate:${coordinateId([lng, lat])}`,
      [MAP_LINK_PARAMS.placeLocation]: coords,
      [MAP_LINK_PARAMS.placeName]: label,
    }),
    label,
  );
}
/** Interpret explicit shared data without fetching redirects or selecting an origin. */
export function classifySharedText(raw: string, config: Config): SharedTextIntent {
  if (
    typeof raw !== "string" ||
    raw.length > MAX_INTAKE_TEXT_LENGTH ||
    new TextEncoder().encode(raw).byteLength > MAX_INTAKE_TEXT_BYTES
  )
    return { kind: "unsupported", reason: "too-large" };
  const text = raw.trim();
  if (
    !text ||
    Array.from(text).some((c) => c.charCodeAt(0) < 32 && ![9, 10, 13].includes(c.charCodeAt(0)))
  )
    return { kind: "unsupported", reason: "unsupported" };
  const travelPlan = parseSharedTravelPlan(text);
  if (travelPlan.kind !== "unrecognized") return travelPlan;
  const direct = readPlaceText(text);
  if (!direct) return { kind: "unsupported", reason: "unsupported" };
  if (direct.lngLat) return placeIntent(direct);
  // Many apps write "name link" on one line.
  const lines = text
    .replace(/https?:\/\/\S+/gi, "\n$&\n")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (lines.length > 1) {
    const labels = lines.filter((s) => !/^[a-z][a-z\d+.-]*:/i.test(s));
    const links = lines.filter((s) => /^[a-z][a-z\d+.-]*:/i.test(s));
    for (const link of links) {
      const parsed = classifySharedText(link, config);
      if (parsed.kind === "map") return parsed;
    }
    if (links.length && labels.length) return search(labels.join(" "));
  }
  if (!/^[a-z][a-z\d+.-]*:/i.test(text)) return search(text);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { kind: "unsupported", reason: "unsupported" };
  }
  if (url.username || url.password) return { kind: "unsupported", reason: "unsupported" };
  const link = parseMapLink(text);
  // Only the search box can look up where an OpenStreetMap element is.
  if (link) return link.osmId ? search(text) : placeIntent(link);
  if (url.origin === new URL(config.webOrigin).origin && url.pathname === "/")
    return queryIntent(
      url.searchParams,
      url.searchParams.get(MAP_LINK_PARAMS.placeName) ||
        url.searchParams.get(MAP_INTENT_PARAMS.query) ||
        "OpenMapX",
    );
  if (
    config.scheme &&
    url.protocol === `${config.scheme.toLowerCase()}:` &&
    !url.host &&
    (url.pathname === "/" || url.pathname === "")
  )
    return queryIntent(url.searchParams, url.searchParams.get("q") || "OpenMapX");
  return { kind: "unsupported", reason: "unsupported" };
}

export const intakeListingSchema = z
  .object({
    items: z.array(intakeItemSchema).max(10),
    canApply: z.boolean(),
    scheme: z.string().regex(/^[a-z][a-z0-9+.-]{0,100}$/),
  })
  .strict();
