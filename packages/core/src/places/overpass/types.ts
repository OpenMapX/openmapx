import type { ContributingRecord } from "@openmapx/mobility-core/contributors";
/** Unified types for all Overpass API interactions. */

export interface OverpassNode {
  type: "node";
  id: number;
  lat: number;
  lon: number;
  tags?: Record<string, string>;
}

export interface OverpassWay {
  geometry?: Array<{ lat: number; lon: number } | null>;
  type: "way";
  id: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
  nodes?: number[];
}

export interface OverpassRelation {
  type: "relation";
  id: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
  members?: OverpassMember[];
}

export interface OverpassMember {
  type: string;
  ref: number;
  role: string;
  geometry?: Array<{ lat: number; lon: number } | null>;
}

export type OverpassElement = OverpassNode | OverpassWay | OverpassRelation;

/** Generic Overpass response with optional `remark` for error diagnostics. */
export interface OverpassResponse extends ContributingRecord {
  elements: OverpassElement[];
  remark?: string;
  /**
   * `area`: answered by a self-hosted engine whose data covers only part of
   * the query's area, because no other engine could be asked or answered.
   * Elements outside its data are missing.
   */
  partial?: "area";
}

export interface LineStringGeometry {
  type: "LineString";
  coordinates: [number, number][];
}

export interface MultiLineStringGeometry {
  type: "MultiLineString";
  coordinates: [number, number][][];
}

export interface PolygonGeometry {
  type: "Polygon";
  coordinates: [number, number][][];
}

export interface MultiPolygonGeometry {
  type: "MultiPolygon";
  coordinates: [number, number][][][];
}
