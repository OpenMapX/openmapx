export interface HikingTrailSummary {
  type: "relation";
  id: number;
  name: string;
  group: "INT" | "NAT" | "REG" | "LOC";
  linear: string;
  symbolDescription: string;
  symbolId: string;
}

export interface HikingTrailDetail extends HikingTrailSummary {
  operator?: string;
  bbox: [number, number, number, number];
  length?: number;
  ascent?: number;
  descent?: number;
  from?: string;
  to?: string;
  roundtrip?: boolean;
  description?: string;
  website?: string;
  wikipedia?: Record<string, string>;
  tags: Record<string, string>;
}

export interface HikingGeoJsonFeature {
  type: "Feature";
  geometry: {
    type: "LineString" | "MultiLineString";
    coordinates: number[][] | number[][][];
  };
  properties: Record<string, unknown>;
}

export interface HikingFeatureCollection {
  type: "FeatureCollection";
  features: HikingGeoJsonFeature[];
}

export interface ShelterFeature {
  type: "Feature";
  geometry: { type: "Point"; coordinates: [number, number] };
  properties: {
    id: number;
    name: string;
    type: string;
    status?: "closed" | "collectKey" | "onRequest" | "intermittent";
    altitude: number | null;
    capacity: number | null;
    url: string;
  };
}

export interface ShelterFeatureCollection {
  type: "FeatureCollection";
  features: ShelterFeature[];
}

export interface MountainShelter {
  id: number;
  name: string;
  coordinates: [number, number];
  type: "refuge" | "cabane" | "gite" | "abri" | "pt_eau" | "pt_passage";
  altitude?: number;
  capacity?: number;
  description?: string;
  url?: string;
}
