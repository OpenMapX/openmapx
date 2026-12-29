"use client";

import {
  matchesSavedPlace,
  PANEL,
  type ReceivedPlace,
  usePlaceStore,
  useReceivedListPlaces,
  useReceivedLists,
  useSavedListOutdated,
  useSavedListPlaces,
  useSavedLists,
  useSavedPlacesStore,
  useSidebarStore,
} from "@openmapx/core";
import { savedPlaceContributors } from "@openmapx/core/saved-place-contributors";
import {
  readCapturedContributors,
  serializeContributors,
} from "@openmapx/mobility-core/contributors";
import type { Map as MaplibreMap } from "maplibre-gl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePinMarker } from "@/hooks/usePinMarker";
import { useDarkMap } from "@/integration-api/map/labelPaint";
import { useMap } from "@/integration-api/map/MapContext";
import type { MapLayerGroup } from "@/integration-api/map/mapLayerGroup";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { useMapOverlayInteraction } from "@/integration-api/map/useMapOverlayInteraction";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { listMarkerIcon } from "@/lib/listIcon";
import { createMarkerSvg } from "@/lib/markerSvg";
import { openSavedPlace } from "@/lib/openSavedPlace";
import { placeListBounds } from "@/lib/placeListBounds";
import { onHoverPinElement, withinHoverPinBox } from "../hoverPin";
import { resultMarkerLayers } from "../resultMarkerLayers";

const SOURCE_ID = "saved-places-source";
const LAYER_ID = "saved-places-layer";
const LABEL_LAYER_ID = "saved-places-labels";
const LAYERS = [LAYER_ID, LABEL_LAYER_ID];

/** Emoji need the browser's colour-emoji font rasterized before entering MapLibre's sprite atlas. */
export function loadListMarkerImage(
  map: MaplibreMap,
  imageId: string,
  icon: string | null,
  isCurrent: () => boolean,
) {
  const glyph = listMarkerIcon(icon);
  const img = new Image(64, 64);
  img.onload = () => {
    if (!isCurrent() || map.hasImage(imageId)) return;
    if ("emoji" in glyph) {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 64;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0);
      ctx.font = '32px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(glyph.emoji, 32, 34, 40);
      map.addImage(imageId, ctx.getImageData(0, 0, 64, 64), { pixelRatio: 2 });
    } else {
      map.addImage(imageId, img, { pixelRatio: 2 });
    }
  };
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    createMarkerSvg("path" in glyph ? glyph.path : ""),
  )}`;
}

function projectSavedPlaces(places: readonly ReceivedPlace[], imageId: string) {
  let hasContributors = false;
  const features = places.map((place) => {
    const coordinates = savedPlaceContributors(place.fieldContributors, ["lat", "lng"]);
    const label = savedPlaceContributors(place.fieldContributors, ["lat", "lng", "name"]);
    hasContributors ||= label.length > 0;
    return {
      type: "Feature" as const,
      geometry: { type: "Point" as const, coordinates: [place.lng, place.lat] },
      properties: {
        id: place.id,
        name: place.name,
        imageId,
        _mapAttributions: serializeContributors(coordinates),
        _mapLabelAttributions: serializeContributors(label),
      },
    };
  });
  return { hasContributors, data: { type: "FeatureCollection" as const, features } };
}

export function SavedPlacesLayer() {
  const { mapRef, mapReady, flyTo, fitBounds } = useMap();
  const dark = useDarkMap();
  const isPanelOpen = useSidebarStore((s) => s.activeSidebarId === PANEL.SAVED);
  const selectedListId = useSavedPlacesStore((s) => s.selectedListId);
  const selectedPlace = usePlaceStore((s) => s.selectedPlace);
  const activeListId = isPanelOpen && selectedListId ? selectedListId : null;
  const { data: ownLists } = useSavedLists();
  const { data: receivedLists } = useReceivedLists();
  const received = receivedLists?.find((list) => list.id === activeListId);
  const { data: ownPlaces } = useSavedListPlaces(received ? null : activeListId);
  const { data: receivedPlaces } = useReceivedListPlaces(received ? activeListId : null);
  const places: readonly ReceivedPlace[] | null | undefined = received ? receivedPlaces : ownPlaces;
  const shown = activeListId !== null && places != null && places.length > 0;
  const icon = (received ?? ownLists?.find((list) => list.id === activeListId))?.icon ?? null;
  const imageId = `saved-list-marker-${encodeURIComponent(icon ?? "bookmark")}`;
  const [hovered, setHovered] = useState<{ listId: string; id: string } | null>(null);
  const hoverPlace =
    shown && hovered?.listId === activeListId
      ? (places.find((place) => place.id === hovered.id) ?? null)
      : null;
  const selectedId = useMemo(
    () =>
      shown && selectedPlace
        ? (places.find((place) => matchesSavedPlace(selectedPlace, place))?.id ?? null)
        : null,
    [shown, selectedPlace, places],
  );
  const hoverPin = hoverPlace?.id === selectedId ? null : hoverPlace;
  const activateHoverPin = useCallback(() => {
    if (hoverPin) openSavedPlace(hoverPin, flyTo);
  }, [hoverPin, flyTo]);
  usePinMarker(
    hoverPin ? [hoverPin.lng, hoverPin.lat] : null,
    hoverPin?.name ?? "",
    true,
    undefined,
    hoverPin ? activateHoverPin : undefined,
    hoverPin ? savedPlaceContributors(hoverPin.fieldContributors, ["lat", "lng"]) : [],
    hoverPin ? savedPlaceContributors(hoverPin.fieldContributors, ["lat", "lng", "name"]) : [],
  );

  const projected = useMemo(
    () => (shown ? projectSavedPlaces(places, imageId) : null),
    [shown, places, imageId],
  );
  useRenderedMapAttributions("saved-places", LAYERS, Boolean(projected?.hasContributors), {
    featureContributorKey: (feature) => {
      const raw =
        feature.properties?.[
          feature.layer.id === LABEL_LAYER_ID ? "_mapLabelAttributions" : "_mapAttributions"
        ];
      if (raw === undefined) return "";
      return typeof raw === "string" ? raw : undefined;
    },
    resolveFeatureContributors: (feature) =>
      readCapturedContributors(
        feature.properties?.[
          feature.layer.id === LABEL_LAYER_ID ? "_mapLabelAttributions" : "_mapAttributions"
        ],
      ) ?? [],
  });

  // Show every place of a list the user opens, once they are known. Right after an import, that
  // is when the imported places have been read too.
  const outdated = useSavedListOutdated(received ? null : activeListId);
  const listToFrame = useSavedPlacesStore((s) => s.listToFrame);
  const toFrame = mapReady && !outdated && activeListId === listToFrame ? places : null;
  useEffect(() => {
    if (!toFrame) return;
    useSavedPlacesStore.getState().listFramed();
    const box = shown && placeListBounds(toFrame);
    if (!box) return;
    fitBounds(
      [
        [box[0], box[1]],
        [box[2], box[3]],
      ],
      undefined,
      // A list of one place has an extent without a size.
      { maxZoom: 16 },
    );
  }, [toFrame, shown, fitBounds]);

  const currentImage = useRef<string | null>(null);
  currentImage.current = shown ? imageId : null;
  useEffect(() => {
    currentImage.current = shown ? imageId : null;
    return () => {
      currentImage.current = null;
    };
  }, [shown, imageId]);
  const group = useMemo<MapLayerGroup | null>(() => {
    if (!projected) return null;
    return {
      sources: { [SOURCE_ID]: { type: "geojson", data: projected.data } },
      images: {
        [imageId]: (map) => {
          const style = map.style;
          loadListMarkerImage(
            map,
            imageId,
            icon,
            () => mapRef.current === map && map.style === style && currentImage.current === imageId,
          );
        },
      },
      layers: resultMarkerLayers(SOURCE_ID, LAYER_ID, LABEL_LAYER_ID, dark).map((layer, i) => ({
        ...layer,
        slot: "route-markers",
        order: 5 + i,
        filter: ["!=", ["get", "id"], selectedId ?? ""],
        ...(layer.id === LABEL_LAYER_ID
          ? {
              paint: {
                ...layer.paint,
                "text-opacity": ["case", ["==", ["get", "id"], hoverPlace?.id ?? ""], 0, 1],
              },
            }
          : {}),
      })),
    };
  }, [projected, imageId, icon, mapRef, selectedId, hoverPlace?.id, dark]);
  useMapLayerGroup(group);

  // Saved places sit with the route pins, above results and ambient overlays.
  useMapOverlayInteraction({
    id: "saved-places",
    layerIds: LAYERS,
    priority: 210,
    enabled: shown,
    onClick: ({ features }) => {
      const place = places?.find((candidate) => candidate.id === features[0]?.properties?.id);
      if (place) openSavedPlace(place, flyTo);
    },
    onHover: (features, event) => {
      if (onHoverPinElement(event)) return;
      const place = features
        ? places?.find((candidate) => candidate.id === features[0]?.properties?.id)
        : undefined;
      if (place && activeListId) {
        setHovered((current) =>
          current?.listId === activeListId && current.id === place.id
            ? current
            : { listId: activeListId, id: place.id },
        );
        return;
      }
      const map = mapRef.current;
      if (map && withinHoverPinBox(map, event, hoverPin ? [hoverPin.lng, hoverPin.lat] : null)) {
        return;
      }
      setHovered(null);
    },
  });

  return null;
}
