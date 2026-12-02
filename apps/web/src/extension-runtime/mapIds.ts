import type { MapLayerGroup } from "@/integration-api/map/mapLayerGroup";

/**
 * MapLibre keeps one namespace per kind of id (source, layer, image) for the
 * whole map, shared by the host, every built-in and every installed
 * integration. An installed integration's ids start with this prefix, so two
 * extensions, or an extension and the host, never take each other's ids.
 */
export function mapIdPrefix(integrationId: string): string {
  return `ext:${integrationId}:`;
}

export interface MapIds {
  prefix: string;
  source(name: string): string;
  layer(name: string): string;
  image(name: string): string;
}

export function createMapIds(integrationId: string): MapIds {
  const prefix = mapIdPrefix(integrationId);
  const id = (name: string) => `${prefix}${name}`;
  return { prefix, source: id, layer: id, image: id };
}

/** Throws when a source, layer or image id of the group lacks the prefix. */
export function assertGroupUsesPrefix(group: MapLayerGroup, prefix: string): void {
  const check = (kind: string, id: string) => {
    if (!id.startsWith(prefix)) throw new Error(`${kind} "${id}" must start with "${prefix}"`);
  };
  for (const id of Object.keys(group.sources)) check("source", id);
  for (const layer of group.layers) check("layer", layer.id);
  for (const id of Object.keys(group.images ?? {})) check("image", id);
}
