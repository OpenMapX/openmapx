"use client";

import type {
  GeoJsonSourceData,
  GeoJsonSourceDataApplyResult,
  GeoJsonSourceDataEntry,
  VectorLineReference,
} from "@openmapx/web-sdk";
import type * as maplibregl from "maplibre-gl";
import type { GeoJSONSource } from "maplibre-gl";

/** A URL-backed tile source is fully described at creation, including on style reload. */
export function ensureUrlTileSource(
  map: Pick<maplibregl.Map, "getSource" | "addSource">,
  id: string,
  source: maplibregl.SourceSpecification,
): void {
  if (!map.getSource(id)) map.addSource(id, source);
}

export type {
  GeoJsonSourceData,
  GeoJsonSourceDataApplyResult,
  GeoJsonSourceDataEntry,
  VectorLineReference,
};

export interface GeoJsonSourceDataBridge {
  /** Retain the newest payload for each source and apply it when possible. */
  publish(entries: readonly GeoJsonSourceDataEntry[]): void;
  /** Apply retained payloads together once every retained source is present. */
  apply(map: maplibregl.Map): GeoJsonSourceDataApplyResult;
  /** Forget retained payloads, either for one source or for the whole bridge. */
  clear(sourceIds?: readonly string[]): void;
}

/**
 * Retain dynamic GeoJSON outside MapLibre's source objects.
 *
 * A style change removes application-owned sources while fetches and React
 * effects continue to run. Writing directly through `getSource()?.setData`
 * loses the payload in that window. This bridge keeps the latest payload and
 * reapplies it to the new source object. A single bridge may represent several
 * related sources; those are updated only when all currently retained sources
 * exist. This is coordinated readiness, not a MapLibre transaction: callers
 * requiring a truly atomic revision should use one mixed-geometry source.
 */
export function createGeoJsonSourceDataBridge(): GeoJsonSourceDataBridge {
  const pending = new Map<string, GeoJsonSourceDataEntry>();
  const applied = new Map<string, { source: GeoJSONSource; data: GeoJsonSourceData }>();

  return {
    publish(entries) {
      for (const entry of entries) {
        const previousPending = pending.get(entry.sourceId);
        const previousApplied = applied.get(entry.sourceId);
        const skippedPendingRevision =
          previousPending !== undefined && previousApplied?.data !== previousPending.data;
        pending.set(
          entry.sourceId,
          skippedPendingRevision && entry.update ? { ...entry, update: undefined } : entry,
        );
      }
    },

    apply(map) {
      if (pending.size === 0) return { status: "applied" };

      const sources = [...pending].map(([sourceId, entry]) => ({
        sourceId,
        entry,
        source: map.getSource(sourceId),
      }));
      const missingSourceIds = sources
        .filter(({ source }) => source === undefined)
        .map(({ sourceId }) => sourceId);
      const incompatibleSources = sources.flatMap(({ sourceId, source }) => {
        if (!source || source.type === "geojson") return [];
        return [
          {
            sourceId,
            sourceType: typeof source.type === "string" ? source.type : "unknown",
          },
        ];
      });

      if (incompatibleSources.length > 0) {
        return { status: "incompatible", incompatibleSources, missingSourceIds };
      }
      if (missingSourceIds.length > 0) return { status: "waiting", missingSourceIds };

      for (const { sourceId, entry, source } of sources) {
        // Missing and incompatible sources returned above, so this cast is now
        // guarded by the runtime source type rather than optional chaining.
        const geoJsonSource = source as GeoJSONSource;
        const previous = applied.get(sourceId);
        if (!previous || previous.source !== geoJsonSource || previous.data !== entry.data) {
          if (
            previous?.source === geoJsonSource &&
            entry.update &&
            typeof geoJsonSource.updateData === "function"
          ) {
            void geoJsonSource.updateData(entry.update);
          } else {
            void geoJsonSource.setData(entry.data);
          }
        }
        applied.set(sourceId, { source: geoJsonSource, data: entry.data });
      }
      return { status: "applied" };
    },

    clear(sourceIds) {
      if (!sourceIds) {
        pending.clear();
        applied.clear();
        return;
      }
      for (const sourceId of sourceIds) {
        pending.delete(sourceId);
        applied.delete(sourceId);
      }
    },
  };
}

type VectorLineCandidate = {
  id: string;
  type: string;
  source?: unknown;
  sourceLayer?: unknown;
  "source-layer"?: unknown;
};

function matchVectorLineReference(
  layer: VectorLineCandidate,
  sourceHints: readonly RegExp[],
): VectorLineReference | null {
  if (layer.type !== "line") return null;

  const source = layer.source;
  const sourceLayer = layer.sourceLayer ?? layer["source-layer"];
  if (typeof source !== "string" || typeof sourceLayer !== "string") return null;

  const matches = sourceHints.some((hint) => hint.test(layer.id) || hint.test(sourceLayer));
  return matches ? { source, sourceLayer } : null;
}

export function findVectorLineReference(
  map: maplibregl.Map,
  sourceHints: readonly RegExp[],
): VectorLineReference | null {
  if (typeof map.getLayersOrder === "function" && typeof map.getLayer === "function") {
    for (const id of map.getLayersOrder()) {
      const layer = map.getLayer(id) as VectorLineCandidate | undefined;
      if (!layer) continue;
      const match = matchVectorLineReference(layer, sourceHints);
      if (match) return match;
    }
    return null;
  }

  const layers = map.getStyle()?.layers;
  if (!layers) return null;

  for (const layer of layers) {
    const match = matchVectorLineReference(layer as VectorLineCandidate, sourceHints);
    if (match) return match;
  }

  return null;
}

export function setLayerVisibility(map: maplibregl.Map, layerId: string, visible: boolean): void {
  if (!map.getLayer(layerId)) return;
  map.setLayoutProperty(layerId, "visibility", visible ? "visible" : "none");
}
