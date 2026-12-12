import type { OsmFilter } from "@openmapx/core";

const OVERPASS_BBOX_DEG = 0.002; // ~220 m half-width — tight enough to avoid neighbouring stations

export function buildOsmFilterLookupQuery(lat: number, lng: number, filters: OsmFilter[]): string {
  const bboxStr = `${lat - OVERPASS_BBOX_DEG},${lng - OVERPASS_BBOX_DEG},${lat + OVERPASS_BBOX_DEG},${lng + OVERPASS_BBOX_DEG}`;

  const escapeOql = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const lines = filters
    .flatMap((f) => [
      `node["${escapeOql(f.key)}"="${escapeOql(f.value)}"](${bboxStr});`,
      `way["${escapeOql(f.key)}"="${escapeOql(f.value)}"](${bboxStr});`,
    ])
    .join("\n  ");
  return `[out:json][timeout:10];\n(\n  ${lines}\n);\nout center 10;`;
}
