import type { BBox } from "@openmapx/core";

export function buildStopPositionQuery(bbox: BBox): string {
  const [w, s, e, n] = bbox;
  return `[out:json][timeout:25];node["public_transport"="stop_position"](${s},${w},${n},${e});out body;`;
}
