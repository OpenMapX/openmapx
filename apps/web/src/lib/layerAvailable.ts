import type { MapLayer } from "@openmapx/core";
import type { ClientEnv } from "@/integration-api/runtime/env";

export function layerAvailable(env: ClientEnv | null, layer: MapLayer): boolean {
  switch (layer) {
    case "default":
      return true;
    case "satellite":
      return env?.imagery?.available === true;
    case "cycling":
      return Boolean(env?.cyclOsmTileUrlTemplate);
    case "terrain":
      return Boolean(env?.terrainDemTilejsonUrl);
  }
  return false;
}
