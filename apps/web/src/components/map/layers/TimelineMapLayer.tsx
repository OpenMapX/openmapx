"use client";

import {
  PANEL,
  type PersonalTimelineDayV1,
  usePersonalTimelineDay,
  usePersonalTimelineStore,
  useSession,
  useSidebarStore,
  useTimelineConnection,
} from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";
import { useEffect, useMemo, useRef } from "react";
import { calendarDateInTimeZone } from "@/components/panels/timeline/TimelineDayHeader";
import { useMap } from "@/integration-api/map/MapContext";
import type { MapLayerGroup, SlottedLayer } from "@/integration-api/map/mapLayerGroup";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { useMapOverlayInteraction } from "@/integration-api/map/useMapOverlayInteraction";
import { PRIMARY_BLUE_HEX } from "@/integration-api/runtime/theme";

export const PERSONAL_TIMELINE_TRACKS_SOURCE_ID = "personal-timeline-tracks-source";
export const PERSONAL_TIMELINE_VISITS_SOURCE_ID = "personal-timeline-visits-source";
export const PERSONAL_TIMELINE_TRACKS_LAYER_ID = "personal-timeline-tracks-layer";
export const PERSONAL_TIMELINE_VISITS_LAYER_ID = "personal-timeline-visits-layer";
// Queried together, so a visit drawn over its track is the one picked.
const TIMELINE_INTERACTIVE_LAYER_IDS = [
  PERSONAL_TIMELINE_VISITS_LAYER_ID,
  PERSONAL_TIMELINE_TRACKS_LAYER_ID,
];
// Above context overlays such as air quality, below search results and saved places.
const TIMELINE_INTERACTION_PRIORITY = 100;

function withSlot(
  layer: maplibregl.AddLayerObject,
  slot: SlottedLayer["slot"],
  order: number,
): SlottedLayer {
  return { ...layer, slot, order } as SlottedLayer;
}

/**
 * Produce one normalized descriptor for a timeline day. Selection stays a
 * paint expression over the shared sources, so a day never creates a layer per
 * entry and the highlight survives the normal style-rebuild lifecycle.
 */
function buildTimelineLayerGroup(
  day: PersonalTimelineDayV1,
  selectedEntryId: string | null,
): MapLayerGroup {
  const selectedId = selectedEntryId ?? "";
  const isSelected: maplibregl.ExpressionSpecification = ["==", ["get", "id"], selectedId];

  return {
    sources: {
      [PERSONAL_TIMELINE_TRACKS_SOURCE_ID]: { type: "geojson", data: day.map.tracks },
      [PERSONAL_TIMELINE_VISITS_SOURCE_ID]: { type: "geojson", data: day.map.visits },
    },
    layers: [
      withSlot(
        {
          id: PERSONAL_TIMELINE_TRACKS_LAYER_ID,
          type: "line",
          source: PERSONAL_TIMELINE_TRACKS_SOURCE_ID,
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": ["case", isSelected, "#0f172a", PRIMARY_BLUE_HEX],
            "line-opacity": ["case", isSelected, 1, 0.72],
            "line-width": ["case", isSelected, 6, 3],
          },
        },
        "overlay-lines",
        24,
      ),
      withSlot(
        {
          id: PERSONAL_TIMELINE_VISITS_LAYER_ID,
          type: "circle",
          source: PERSONAL_TIMELINE_VISITS_SOURCE_ID,
          paint: {
            "circle-radius": ["case", isSelected, 10, 6],
            "circle-color": ["case", isSelected, "#0f172a", PRIMARY_BLUE_HEX],
            "circle-stroke-color": "#ffffff",
            "circle-stroke-width": ["case", isSelected, 4, 2],
          },
        },
        "overlay-points",
        23,
      ),
    ],
  };
}

function ActiveTimelineGeometry({ ownerId, date }: { ownerId: string; date: string }) {
  const { fitBounds } = useMap();
  const dayQuery = usePersonalTimelineDay(ownerId, date, true);
  const selectedEntryId = usePersonalTimelineStore((state) => state.selectedEntryId);
  const selectEntry = usePersonalTimelineStore((state) => state.selectEntry);
  // Like the panel, show nothing of a day that could not be read again.
  const day = dayQuery.data?.date === date && !dayQuery.error ? dayQuery.data : null;
  const group = useMemo(
    () => (day ? buildTimelineLayerGroup(day, selectedEntryId) : null),
    [day, selectedEntryId],
  );
  const lastFittedKey = useRef<string | null>(null);

  useMapLayerGroup(group);

  useEffect(() => {
    if (!day?.bounds) return;
    const fitKey = `${ownerId}:${date}`;
    if (lastFittedKey.current === fitKey) return;
    lastFittedKey.current = fitKey;
    const [west, south, east, north] = day.bounds;
    fitBounds(
      [
        [west, south],
        [east, north],
      ],
      80,
      // A day at a single place has an extent without a size.
      { maxZoom: 16 },
    );
  }, [date, day, fitBounds, ownerId]);

  // Through the overlay arbiter, which also tells the plain-map click handler
  // the click was taken: a tap on the track used to drop a pin under it too.
  useMapOverlayInteraction({
    id: "personal-timeline",
    layerIds: TIMELINE_INTERACTIVE_LAYER_IDS,
    priority: TIMELINE_INTERACTION_PRIORITY,
    enabled: !!day,
    onClick: ({ features }) => {
      const id = features.find((feature) => feature.properties?.id)?.properties?.id;
      if (typeof id === "string" && id.length > 0) selectEntry(id);
    },
  });

  return null;
}

function ActiveTimelineConnection({ ownerId, date }: { ownerId: string; date: string }) {
  const connectionQuery = useTimelineConnection(ownerId);
  const connection = connectionQuery.data?.connection ?? null;
  const today = connection ? calendarDateInTimeZone(new Date(), connection.timeZone) : null;
  const canRead =
    connectionQuery.data?.connected === true &&
    connection?.status !== "invalid" &&
    today !== null &&
    date <= today;

  if (!canRead) return null;
  return <ActiveTimelineGeometry ownerId={ownerId} date={date} />;
}

/** Temporary, read-only geometry for the active personal-timeline day. */
export function TimelineMapLayer() {
  const active = useSidebarStore((state) => state.activeSidebarId === PANEL.TIMELINE);
  const selectedDate = usePersonalTimelineStore((state) => state.selectedDate);
  const { data: session, isPending } = useSession();
  const ownerId = session?.user?.id ?? null;

  if (!active || isPending || !ownerId || !selectedDate) return null;
  return <ActiveTimelineConnection ownerId={ownerId} date={selectedDate} />;
}
