import { createHash, randomBytes } from "node:crypto";
import {
  MAX_EXPIRES_IN_DAYS,
  MAX_SHARES_PER_USER,
  MAX_SNAPSHOT_PLACES,
  type OwnerShare,
  type PublicListShare,
  type PublicRouteShare,
  type RouteSharePayload,
  type RouteShareWaypoint,
  SHARE_TOKEN_PATTERN,
  type ShareWaypointSchedule,
  type StoredListSnapshot,
  sharingListSnapshotSchema,
  sharingOwnerSchema,
  sharingRouteSchema,
} from "@openmapx/core/api-contracts";
import {
  parseSavedPlaceContributors,
  type SavedPlaceFieldContributors,
} from "@openmapx/core/saved-place-contributors";
import { shareLink } from "../db/share-link-schema";

export type {
  OwnerShare,
  PublicListShare,
  PublicRouteShare,
  RouteSharePayload,
  RouteShareWaypoint,
  ShareWaypointSchedule,
  StoredListSnapshot,
};
export { MAX_EXPIRES_IN_DAYS, MAX_SHARES_PER_USER, MAX_SNAPSHOT_PLACES, SHARE_TOKEN_PATTERN };
export type ShareMode = "live" | "snapshot";
export type ShareTargetType = "list" | "route";
export function generateShareToken(): string {
  return randomBytes(32).toString("base64url");
}

/** SHA-256 of the raw token, base64url. The raw token is never persisted. */
export function hashShareToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("base64url");
}

export function isExpired(row: { expiresAt: Date | null }, now: Date): boolean {
  return row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime();
}

const storedRoute = sharingRouteSchema.strip();
export function validateRouteShare(input: unknown): RouteSharePayload | null {
  const route = storedRoute.safeParse(input).data;
  if (!route) return null;
  if (!route.schedules?.some(Boolean)) delete route.schedules;
  return route;
}

/** The snapshot format every new snapshot share is written in. */
export const SHARE_SNAPSHOT_VERSION = 1;

export type StoredShareSnapshot =
  | { targetType: "route"; route: RouteSharePayload }
  | { targetType: "list"; list: StoredListSnapshot };

/**
 * Read a stored snapshot with the parser of its target type and format
 * version. A version this code does not know reads as unavailable.
 */
export function parseStoredSnapshot(
  targetType: string,
  snapshotVersion: number | null,
  snapshot: unknown,
): StoredShareSnapshot | null {
  if (snapshotVersion !== SHARE_SNAPSHOT_VERSION) return null;
  if (targetType === "route") {
    const route = validateRouteShare(snapshot);
    return route ? { targetType, route } : null;
  }
  if (targetType === "list") {
    const list = parseStoredListSnapshot(snapshot);
    return list ? { targetType, list } : null;
  }
  return null;
}

function waypointName(waypoint: RouteShareWaypoint): string {
  if (waypoint.label?.trim()) return waypoint.label.trim();
  return `${waypoint.lat.toFixed(4)}, ${waypoint.lng.toFixed(4)}`;
}

export function routeShareLabel(route: RouteSharePayload): string {
  const first = route.waypoints[0];
  const last = route.waypoints.at(-1);
  // The share schema requires at least two waypoints.
  if (!first || !last) throw new RangeError("A route share needs at least two waypoints");
  return `${waypointName(first)} → ${waypointName(last)}`;
}

/** Explicit-copy projection of DB rows into the frozen/public place shape. */
export function listSnapshotFrom(
  list: { name: string; icon: string | null },
  places: Array<{
    name: string;
    address: string | null;
    lat: number;
    lng: number;
    note: string | null;
    placeId: string | null;
    ids?: Record<string, string> | null;
    fieldContributors?: SavedPlaceFieldContributors | null;
  }>,
): StoredListSnapshot | null {
  return parseStoredListSnapshot({
    name: list.name,
    icon: list.icon,
    places: places.map((place) => ({
      name: place.name,
      address: place.address,
      lat: place.lat,
      lng: place.lng,
      note: place.note,
      placeId: place.placeId,
      ...(place.ids ? { ids: place.ids } : {}),
      ...(place.fieldContributors == null ? {} : { fieldContributors: place.fieldContributors }),
    })),
  });
}

export function parseStoredListSnapshot(value: unknown): StoredListSnapshot | null {
  if (typeof value !== "object" || value === null) return null;
  const { name, icon, places } = value as Record<string, unknown>;
  if (typeof name !== "string") return null;
  if (icon !== null && typeof icon !== "string") return null;
  if (!Array.isArray(places) || places.length > MAX_SNAPSHOT_PLACES) return null;
  const parsed: unknown[] = [];
  for (const candidate of places) {
    if (typeof candidate !== "object" || candidate === null) return null;
    const place = candidate as Record<string, unknown>;
    if (typeof place.name !== "string") return null;
    if (typeof place.lat !== "number" || typeof place.lng !== "number") return null;
    const fieldContributors =
      place.fieldContributors === undefined
        ? undefined
        : parseSavedPlaceContributors(place.fieldContributors);
    if (place.fieldContributors !== undefined && fieldContributors === undefined) return null;
    parsed.push({
      ...(fieldContributors === undefined ? {} : { fieldContributors }),
      name: place.name,
      address: typeof place.address === "string" ? place.address : null,
      lat: place.lat,
      lng: place.lng,
      note: typeof place.note === "string" ? place.note : null,
      ...(place.ids === undefined ? {} : { ids: place.ids }),
      placeId: typeof place.placeId === "string" ? place.placeId : null,
    });
  }
  const result = sharingListSnapshotSchema.safeParse({
    name,
    icon: (icon as string | null) ?? null,
    places: parsed,
  });
  return result.success ? result.data : null;
}

export function toPublicListShare(mode: ShareMode, snap: StoredListSnapshot): PublicListShare {
  return { type: "list", mode, name: snap.name, icon: snap.icon, places: snap.places };
}

export function toPublicRouteShare(route: RouteSharePayload): PublicRouteShare {
  return { type: "route", mode: "snapshot", route };
}

/** Columns `toOwnerShare` reads, so owner queries never load the hash or snapshot. */
export const ownerShareColumns = {
  id: shareLink.id,
  targetType: shareLink.targetType,
  targetId: shareLink.targetId,
  mode: shareLink.mode,
  label: shareLink.label,
  createdAt: shareLink.createdAt,
  updatedAt: shareLink.updatedAt,
  expiresAt: shareLink.expiresAt,
};

/** Owner projection: every field copied explicitly — never the hash or snapshot. */
export function toOwnerShare(row: {
  id: string;
  targetType: string;
  targetId: string | null;
  mode: string;
  label: string;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date | null;
}): OwnerShare {
  return sharingOwnerSchema.parse({
    id: row.id,
    targetType: row.targetType,
    targetId: row.targetId,
    mode: row.mode,
    label: row.label,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
  });
}
