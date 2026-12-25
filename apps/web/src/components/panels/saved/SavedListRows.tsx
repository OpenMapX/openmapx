"use client";

import Box from "@mui/material/Box";
import {
  type CategoryPlace,
  type Place,
  type PlaceSelection,
  presentOpeningHoursInfo,
  type ReceivedPlace,
  resolveDistanceReference,
  useMapStore,
  useOpeningHoursClock,
} from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { captureFieldContributors } from "@openmapx/mobility-core/contributors";
import { onlineManager } from "@tanstack/react-query";
import {
  type ReactNode,
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { PlaceResultRow } from "@/components/ui/PlaceResultRow";
import { ResultList } from "@/components/ui/ResultListItem";
import { savedPlaceToPlace } from "@/lib/openSavedPlace";
import { useNearbySavedRows, useSavedPlaceResolution } from "./useSavedListRowsEnrichment";

const MAX_CONCURRENT_DETAILS = 3;

function rowPlace(saved: Place, details: Place | null | undefined, now: number): CategoryPlace {
  const fields: Record<string, readonly Attribution[]> = {};
  if (details) {
    for (const field of Object.keys(details)) {
      if (field !== "contributors" && field !== "fieldContributors")
        Object.assign(fields, captureFieldContributors(details, field));
    }
  }
  // Stored values retain their captured owners even when a nearby resolver has a different title.
  for (const field of ["name", "coordinates", ...(saved.address ? ["address"] : [])]) {
    for (const key of Object.keys(fields)) {
      if (key === field || key.startsWith(`${field}.`)) delete fields[key];
    }
    for (const [key, value] of Object.entries(saved.fieldContributors ?? {})) {
      if (key === field || key.startsWith(`${field}.`)) fields[key] = value;
    }
  }
  return {
    ...details,
    id: saved.id,
    name: saved.name,
    coordinates: saved.coordinates,
    address: saved.address || details?.address,
    openingHoursInfo: presentOpeningHoursInfo(
      details?.openingHoursInfo,
      details?.openingHours,
      now,
    ),
    fieldContributors: fields,
  };
}

export function SavedListRows<T extends ReceivedPlace>({
  places,
  onSelect,
  renderNote,
}: {
  places: T[];
  onSelect: (place: T) => void;
  /** Notes belong to the owner of the list; a list shared by someone else has none. */
  renderNote?: (place: T) => ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [settled, setSettled] = useState<Map<string, Place | null | undefined>>(() => new Map());
  const online = useSyncExternalStore(
    onlineManager.subscribe,
    () => onlineManager.isOnline(),
    () => true,
  );
  const now = useOpeningHoursClock();
  const [prevOnline, setPrevOnline] = useState(online);
  if (prevOnline !== online) {
    setPrevOnline(online);
    // Undefined marks paused acquisition; retry it on reconnect without polling completed rows.
    if (online) {
      setSettled((previous) => new Map([...previous].filter(([, value]) => value !== undefined)));
    }
  }
  const userLocation = useMapStore((s) => s.userLocation);
  const distanceReference = resolveDistanceReference({
    anchor: null,
    searchBbox: null,
    userLocation,
  });
  const rows = useMemo(
    () =>
      places.map((saved) => {
        const place = savedPlaceToPlace(saved);
        return {
          saved,
          place,
          key: JSON.stringify([place.id, place.coordinates, place.name, Boolean(place.address)]),
        };
      }),
    [places],
  );
  const nearby = useNearbySavedRows(root, rows);

  const complete = useCallback((key: string, place: Place | null | undefined) => {
    setSettled((previous) => new Map(previous).set(key, place));
  }, []);
  const active = rows
    .filter((row) => nearby.has(row.key) && !settled.has(row.key))
    .slice(0, MAX_CONCURRENT_DETAILS);
  return (
    <Box ref={root}>
      {active.map((row) => (
        <SavedPlaceResolver
          key={row.key}
          place={row.place}
          identity={row.key}
          onComplete={complete}
        />
      ))}
      <ResultList
        items={rows}
        getKey={(row) => row.saved.id}
        renderItem={(row) => {
          const details = settled.get(row.key);
          const place = rowPlace(row.place, details, now);
          const summary = details?.photos?.[0]
            ? { id: place.id, photo: details.photos[0] }
            : undefined;
          return (
            <Box
              key={row.saved.id}
              data-saved-place-id={row.saved.id}
              data-saved-place-key={row.key}
            >
              <PlaceResultRow
                place={place}
                summary={summary}
                onSelect={() => onSelect(row.saved)}
                distanceReference={distanceReference}
                loading={online && nearby.has(row.key) && !settled.has(row.key)}
                footer={renderNote?.(row.saved)}
              />
            </Box>
          );
        }}
      />
    </Box>
  );
}

function SavedPlaceResolver({
  place,
  identity,
  onComplete,
}: {
  place: PlaceSelection;
  identity: string;
  onComplete: (key: string, place: Place | null | undefined) => void;
}) {
  useSavedPlaceResolution(place, identity, onComplete);
  return null;
}
