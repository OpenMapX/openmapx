import { type ContributingRecord, parseContributors } from "@openmapx/mobility-core/contributors";
import type { RoadAlertType } from "../navigation/alerts";
import type { LngLat } from "../types/geometry";
import { type ApiClient, apiClient } from "./client";
import { API_ENDPOINTS } from "./endpoints";

/**
 * A road carrying an approach alert, and the travel directions along it the
 * alert applies to. Directions are relative to the OSM way's digitisation:
 * `forward` traffic follows `line` in index order.
 */
export interface RoadAlertRoad {
  /** OSM way id. */
  wayId: number;
  /** The way's geometry a few tens of metres either side of the alert. */
  line: LngLat[];
  /** Index of the alert's position on this road within `line`. */
  anchorIndex: number;
  forward: boolean;
  backward: boolean;
}

/** An approach alert before it is projected onto a route. */
export interface RawRoadAlert extends ContributingRecord {
  id: string;
  type: RoadAlertType;
  /** The mapped OSM node position. */
  lat: number;
  lng: number;
  speedLimitKmh?: number;
  /** Roads the alert applies to; an alert on none never reaches a route. */
  roads: RoadAlertRoad[];
}

export interface AlertBBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

/**
 * Fetch approach alerts (speed cameras, level crossings, stop signs, speed
 * bumps) within a bounding box, each with the roads it applies to. Returns null
 * on any error or for a corridor too large for the server to query — this is
 * an optional layer that must never break navigation. An alert without an id
 * is left out. One without road information (an answer cached before the server
 * sent it) gets no roads, so it is never attached to a route.
 */
export async function fetchRoadAlerts(
  bbox: AlertBBox,
  { client = apiClient, signal }: { client?: ApiClient; signal?: AbortSignal } = {},
): Promise<RawRoadAlert[] | null> {
  try {
    const res = await client.get<ContributingRecord & { alerts?: RawRoadAlert[] }>(
      API_ENDPOINTS.navigationAlerts,
      { bbox: `${bbox.south},${bbox.west},${bbox.north},${bbox.east}` },
      signal ? { signal } : {},
    );
    // Alerts from multiple boxes are merged by the caller. Keep the receipt on each alert.
    const contributors = parseContributors(res.contributors);
    return (res.alerts ?? [])
      .filter(({ id }) => typeof id === "string" && id !== "")
      .map((alert) => ({
        ...alert,
        ...(contributors === undefined ? {} : { contributors }),
        roads: Array.isArray(alert.roads) ? alert.roads : [],
      }));
  } catch {
    return null;
  }
}
