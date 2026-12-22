import type { JourneyIntent } from "@openmapx/core/api-contracts";
import {
  isPersistablePlaceId,
  isSavedReference,
  parseId,
  savedPlaceIds,
  validSavedIdentity,
} from "@openmapx/core/place-ids";
import { OSM_SEARCH_SCHEMA_VERSION } from "@openmapx/core/published-data";
import {
  parseSavedPlaceContributors,
  SAVED_PLACE_FIELDS,
  type SavedPlaceFieldContributors,
} from "@openmapx/core/saved-place-contributors";

type Audience = "private" | "public";
type Destination = {
  lat: number;
  lng: number;
  name: string;
  address?: string | null;
  placeId?: string | null;
  ids?: Record<string, string> | null;
  fieldContributors?: SavedPlaceFieldContributors | null;
};
type LocalPlace = { id: string; lat: number; lng: number; name: string; entrance: boolean };
type SourceFacts = {
  allowed: ReadonlySet<string>;
  denied: ReadonlySet<string>;
  noShare: ReadonlySet<string>;
  local: ReadonlyMap<string, LocalPlace>;
};

// An identifier and an attribution are different namespaces. Only established
// producer bindings can support an identity. A matching restriction always wins.
const identitySources = new Map([
  ["osm", ["openstreetmap", "osm"]],
  ["overture", ["overture"]],
  ["gers", ["overture"]],
  ["wikidata", ["wikidata"]],
  ["eva", ["db-ris-stations"]],
  ["entur", ["entur-geocoder"]],
  ["nsr", ["entur-geocoder-nsr"]],
]);

const osmKey = (id: string) => id.replace(/^osm:(node|way|relation):/, "osm:$1/");

// Never contact an upstream when saving, exporting or resolving a shared stop.
// One local lookup per batch, even when listing all 500 trips.
async function localPlaces(journeys: readonly JourneyIntent[]) {
  const keys = new Map<string, { kind: string; num: string }>();
  for (const { waypoints } of journeys) {
    for (const { place, label } of waypoints) {
      if (!place?.placeId || !(label || place.routingEntrance)) continue;
      const key = osmKey(place.placeId);
      const [, kind, num] = /^osm:(node|way|relation)\/([1-9]\d{0,18})$/.exec(key) ?? [];
      if (kind && num && BigInt(num) <= 9223372036854775807n) keys.set(key, { kind, num });
    }
  }
  const places = new Map<string, LocalPlace>();
  if (!keys.size) return places;
  const { integrationSql: sql } = await import("../db/index");
  try {
    const [index] =
      await sql`SELECT to_regclass('osm_search.index_state') IS NOT NULL AS installed`;
    if (!index?.installed) return places;
    const rows = await sql<LocalPlace[]>`
      SELECT 'osm:' || p.osm_type || '/' || p.osm_id::text AS id, p.name,
        ST_Y(p.geom) AS lat, ST_X(p.geom) AS lng,
        p.tags->>'entrance' IN ('main','yes','entrance') AS entrance
      FROM jsonb_to_recordset(${JSON.stringify([...keys.values()])}::jsonb) AS k(kind text,num bigint)
      JOIN osm_search.places p ON (p.osm_type,p.osm_id)=(k.kind,k.num)
      JOIN osm_search.index_state s ON s.singleton=1 AND s.status='ready'
        AND s.schema_version=${OSM_SEARCH_SCHEMA_VERSION}`;
    for (const row of rows) places.set(row.id, row);
  } catch {
    // The optional publication may be replaced or removed during this read.
    // Keep the selected destination without attesting to names or entrances.
  }
  return places;
}

export async function loadDestinationFacts(
  journeys: readonly JourneyIntent[] = [],
): Promise<SourceFacts> {
  const [{ getAllIntegrations }, { getGatedSourceIdsSync }] = await Promise.all([
    import("../integration-host"),
    import("./data-use-policy"),
  ]);
  const hasIndex = () =>
    getAllIntegrations().some(
      (owner) =>
        owner.id === "search-osm-aliases" &&
        owner.enabled &&
        owner.manifest.dataSources?.some((source) => source.sourceId === "openstreetmap"),
    );
  const local = hasIndex() ? await localPlaces(journeys) : new Map<string, LocalPlace>();
  // Consult live declarations *after* awaited work, never the licence a client sent.
  const allowed = new Set<string>();
  const denied = new Set(getGatedSourceIdsSync());
  const noShare = new Set<string>();
  for (const owner of getAllIntegrations()) {
    for (const source of owner.manifest.dataSources ?? []) {
      if (source.dataUseClass === "restricted" || source.redistribution?.sourceData === "no")
        denied.add(source.sourceId);
      if (source.redistribution?.sourceData === "unknown") noShare.add(source.sourceId);
      if (owner.enabled) allowed.add(source.sourceId);
    }
  }
  if (!hasIndex()) local.clear();
  return { allowed, denied, noShare, local };
}

function permitted(sourceId: string, facts: SourceFacts, audience: Audience) {
  return (
    facts.allowed.has(sourceId) &&
    !facts.denied.has(sourceId) &&
    (audience === "private" || !facts.noShare.has(sourceId))
  );
}

function permittedIdentity(scheme: string, facts: SourceFacts, audience: Audience) {
  const sources = identitySources.get(scheme);
  return (
    !!sources &&
    ![scheme, ...sources].some(
      (id) => facts.denied.has(id) || (audience === "public" && facts.noShare.has(id)),
    ) &&
    sources.some((id) => facts.allowed.has(id))
  );
}

/** The projection contains no account metadata, notes, labels or trip titles. */
export function projectDestination(input: Destination, facts: SourceFacts, audience: Audience) {
  const { lat, lng, placeId, ids, fieldContributors } = input;
  if (
    !Number.isFinite(lat) ||
    Math.abs(lat) > 90 ||
    !Number.isFinite(lng) ||
    Math.abs(lng) > 180 ||
    !validSavedIdentity(input) ||
    (placeId != null && !isPersistablePlaceId(placeId)) ||
    Object.entries(ids ?? {}).some(([scheme, value]) => !isSavedReference(scheme, value))
  )
    return null;
  const normalized = savedPlaceIds({ id: placeId ?? "", ids: ids ?? undefined });
  const aliases = normalized.ids ?? {};
  const primary = parseId(placeId ?? null);
  const primaryAllowed = primary && permittedIdentity(primary.scheme, facts, audience);
  const filtered = Object.entries(aliases).some(
    ([scheme]) => !permittedIdentity(scheme, facts, audience),
  );
  const evidence =
    fieldContributors == null ? undefined : parseSavedPlaceContributors(fieldContributors);
  if (fieldContributors != null && !evidence) return null;
  const retained: SavedPlaceFieldContributors = {};
  let refused = filtered || (!!primary && !primaryAllowed);
  for (const field of SAVED_PLACE_FIELDS) {
    const credits = evidence?.[field];
    if (!credits) continue;
    if (credits.every((receipt) => permitted(receipt.sourceId, facts, audience)))
      retained[field] = credits;
    else refused = true;
  }
  // An unrelated blocked receipt cannot erase a complete independent credit.
  // Never keep a value with just a subset of its original contributors.
  const keep = (field: "name" | "address") =>
    retained[field] !== undefined || (!refused && !primary && !ids);
  return {
    lat,
    lng,
    name: keep("name") ? input.name : "",
    address: keep("address") ? (input.address ?? null) : null,
    placeId: primaryAllowed ? normalized.placeId : null,
    ...(!refused && ids && normalized.ids && { ids }),
    ...(evidence && (Object.keys(retained).length || !refused) && { fieldContributors: retained }),
  };
}

export function projectSavedRow<T extends Destination>(row: T, facts: SourceFacts) {
  const projected = projectDestination(row, facts, "private");
  if (!projected) throw new Error("Invalid saved place");
  return {
    ...row,
    ...projected,
    ...(row.ids !== undefined && { ids: projected.ids ?? null }),
    ...(row.fieldContributors !== undefined && {
      fieldContributors: projected.fieldContributors ?? null,
    }),
  };
}

/** V2 has no space for an arbitrary attribution receipt. A supplied label can
 * survive only as the exact name of the same published OSM record, whose
 * source can be checked again from the compact reference. */
export function projectJourney(
  intent: JourneyIntent,
  facts: SourceFacts,
  audience: Audience,
): JourneyIntent {
  return {
    ...intent,
    waypoints: intent.waypoints.map(({ lat, lng, label, place }) => {
      const point = { lat, lng };
      if (!place?.placeId) return point;
      const projected = projectDestination({ ...place, ...point, name: "" }, facts, audience);
      if (!projected?.placeId) return point;
      const { placeId, ids } = projected;
      const primary = parseId(placeId);
      // A trip has no place to carry a separate alias relationship. Keep only
      // the matching primary reference, without growing a near-limit intent.
      const aliases =
        ids && primary && ids[primary.scheme] === primary.value
          ? { [primary.scheme]: primary.value }
          : undefined;
      const local = facts.local.get(osmKey(placeId));
      const match =
        local &&
        (!place.ids || ids) &&
        permitted("openstreetmap", facts, audience) &&
        Math.abs(local.lat - lat) <= 1e-6 &&
        Math.abs(local.lng - lng) <= 1e-6;
      const entrance = place.routingEntrance;
      return {
        ...point,
        ...(match && label === local.name && { label }),
        place: {
          placeId,
          ...(aliases && { ids: aliases }),
          ...(match &&
            local.entrance &&
            entrance &&
            entrance[0] === local.lng &&
            entrance[1] === local.lat && { routingEntrance: entrance }),
        },
      };
    }),
  };
}
