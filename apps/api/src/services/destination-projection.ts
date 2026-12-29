import type { JourneyIntent } from "@openmapx/core/api-contracts";
import {
  isPersistablePlaceId,
  isPlaceAlias,
  isSavedReference,
  MAX_SAVED_PLACE_IDS,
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
import type { TransitProvider } from "@openmapx/integration-framework";
import { haversineMeters } from "@openmapx/mobility-core/geo";
import { activePlaceResolverOwners } from "./place-resolver-owners";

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
  bindings: ReadonlyMap<string, readonly string[]>;
  allowed: ReadonlySet<string>;
  denied: ReadonlySet<string>;
  noShare: ReadonlySet<string>;
  /** null means the installed index failed, not a successful lookup with no match. */
  local: ReadonlyMap<string, LocalPlace> | null;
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
  ["oa", ["ourairports"]],
  ["coops", ["noaa-co-ops"]],
  ["pegel", ["wsv-pegelonline"]],
  ["ioc", ["ioc-sealevel"]],
  ["ca-iwls", ["dfo-iwls"]],
  ["kartverket", ["kartverket-sehavniva"]],
  ["maptiler", ["maptiler"]],
  ["didok", ["opentransportdata-ch-master-data"]],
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
    // Keep an empty ready index distinguishable from one currently being replaced.
    const rows = await sql<LocalPlace[]>`
      SELECT 'osm:' || p.osm_type || '/' || p.osm_id::text AS id, p.name,
        ST_Y(p.geom) AS lat, ST_X(p.geom) AS lng,
        p.tags->>'entrance' IN ('main','yes','entrance') AS entrance
      FROM osm_search.index_state s
      LEFT JOIN (
        jsonb_to_recordset(${JSON.stringify([...keys.values()])}::jsonb) AS k(kind text,num bigint)
        JOIN osm_search.places p ON (p.osm_type,p.osm_id)=(k.kind,k.num)
      ) ON true
      WHERE s.singleton=1 AND s.status='ready'
        AND s.schema_version=${OSM_SEARCH_SCHEMA_VERSION}`;
    if (!rows.length) return null;
    for (const row of rows) if (row.id) places.set(row.id, row);
  } catch {
    // The optional publication may be replaced or removed during this read.
    return null;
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
  const bindings = new Map(identitySources);
  const owners = getAllIntegrations();
  const integrations = new Map(owners.map((owner) => [owner.id, owner]));
  const bind = (scheme: string, ownerId: string, provider?: TransitProvider) => {
    if (identitySources.has(scheme)) return;
    const owner = integrations.get(ownerId);
    if (!owner?.enabled) denied.add(scheme);
    const declared = (owner?.manifest.dataSources ?? []).map((s) => s.sourceId);
    // Local MOTIS and Transitous share one manifest but different prefixes
    // and permissions. Only use receipts from the provider's own manifest.
    const attributed = declared.filter((id) =>
      provider?.attribution?.some((receipt) => receipt.sourceId === id),
    );
    const sources = attributed.length ? attributed : declared;
    bindings.set(scheme, [...(bindings.get(scheme) ?? []), ...sources]);
  };
  for (const owner of owners) {
    for (const provider of (owner.providers?.get("transit") ?? []) as TransitProvider[]) {
      if (provider.prefix?.endsWith(":")) bind(provider.prefix.slice(0, -1), owner.id, provider);
    }
    for (const source of owner.manifest.dataSources ?? []) {
      if (source.dataUseClass === "restricted" || source.redistribution?.sourceData === "no")
        denied.add(source.sourceId);
      if (source.redistribution?.sourceData === "unknown") noShare.add(source.sourceId);
      if (owner.enabled) allowed.add(source.sourceId);
    }
  }
  if (!hasIndex()) local?.clear();
  for (const [scheme, owner] of activePlaceResolverOwners()) bind(scheme, owner);
  return { allowed, denied, noShare, local, bindings };
}

function permitted(sourceId: string, facts: SourceFacts, audience: Audience) {
  return (
    facts.allowed.has(sourceId) &&
    !facts.denied.has(sourceId) &&
    (audience === "private" || !facts.noShare.has(sourceId))
  );
}

function permittedIdentity(scheme: string, facts: SourceFacts, audience: Audience) {
  const sources = facts.bindings.get(scheme);
  return (
    !!sources &&
    ![scheme, ...sources].some(
      (id) => facts.denied.has(id) || (audience === "public" && facts.noShare.has(id)),
    ) &&
    ((sources.length === 0 && audience === "private") ||
      sources.some((id) => facts.allowed.has(id)))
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
    (ids != null && (typeof ids !== "object" || Array.isArray(ids))) ||
    Object.keys(ids ?? {}).length > MAX_SAVED_PLACE_IDS ||
    (placeId != null && typeof placeId !== "string") ||
    !validSavedIdentity(input) ||
    (placeId != null && !isPersistablePlaceId(placeId)) ||
    Object.entries(ids ?? {}).some(
      ([scheme, value]) => typeof value !== "string" || !isSavedReference(scheme, value),
    )
  )
    return null;
  const normalized = savedPlaceIds({ id: placeId ?? "", ids: ids ?? undefined });
  const aliases = normalized.ids ?? {};
  const primary = parseId(placeId ?? null);
  // An opaque private bookmark is not proof of permission to distribute
  // the reference, its aliases or any of the publisher's fields.
  const primaryAllowed =
    primary &&
    (permittedIdentity(primary.scheme, facts, audience) ||
      (audience === "private" &&
        !facts.bindings.has(primary.scheme) &&
        !facts.denied.has(primary.scheme)));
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
    retained[field] !== undefined ||
    (!refused &&
      ((!primary && !ids) ||
        (audience === "private" && !evidence && !!primary && facts.bindings.has(primary.scheme))));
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

export function projectSavedRow<T extends Destination>(
  row: T,
  facts: SourceFacts,
  audience: Audience = "private",
) {
  // A newer contributor or identity format must not hide the rest of the
  // list. Retain the owner's coordinates and annotations without rewriting it.
  const projected = projectDestination(row, facts, audience) ?? {
    lat: row.lat,
    lng: row.lng,
    name: "",
    address: null,
    placeId: null,
    ids: undefined,
    fieldContributors: undefined,
  };
  return {
    ...row,
    ...projected,
    ...(row.ids !== undefined && { ids: projected.ids ?? null }),
    ...(row.fieldContributors !== undefined && {
      fieldContributors: projected.fieldContributors ?? null,
    }),
  };
}

/** Uncredited file text belongs to the primary bookmark or the point. Extra
 * matching IDs can be unavailable on this instance. Never retry a refused
 * primary, contributor receipt or explicitly restricted source as plain text. */
export function projectImportedPlace<T extends Destination>(place: T, facts: SourceFacts) {
  const projected = projectSavedRow(place, facts);
  if (!place.ids || place.fieldContributors || (place.placeId && projected.ids)) return projected;
  for (const scheme of Object.keys(place.ids)) {
    if (
      !isPlaceAlias(scheme) ||
      facts.denied.has(scheme) ||
      facts.bindings.get(scheme)?.some((source) => facts.denied.has(source))
    )
      return projected;
  }
  const { name, address } = projectSavedRow({ ...place, ids: null }, facts);
  return { ...projected, name, address };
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
      if (!primary || !permittedIdentity(primary.scheme, facts, audience)) return point;
      // A trip has no place to carry a separate alias relationship. Keep only
      // the matching primary reference, without growing a near-limit intent.
      const aliases =
        ids && primary && ids[primary.scheme] === primary.value
          ? { [primary.scheme]: primary.value }
          : undefined;
      const local = facts.local?.get(osmKey(placeId));
      // Different renderers can choose different centroids for the same
      // polygon. A nearby point alone never establishes identity or an entrance.
      const tolerance = /^osm:(way|relation)[/:]/.test(placeId) ? 25 : 2;
      const match =
        local &&
        (!place.ids || ids) &&
        permitted("openstreetmap", facts, audience) &&
        haversineMeters(local.lat, local.lng, lat, lng) <= tolerance;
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
