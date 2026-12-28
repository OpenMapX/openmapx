"use client";

import Box from "@mui/material/Box";
import {
  type CategoryPlace,
  type DistanceReference,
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
  memo,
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

function rowPlace(
  saved: Place,
  hasStoredName: boolean,
  details: Place | null | undefined,
  now: number,
): CategoryPlace {
  // A row saved without a name shows its coordinates until the details name it.
  const detailsName = hasStoredName ? undefined : details?.name;
  const fields: Record<string, readonly Attribution[]> = {};
  if (details) {
    for (const field of Object.keys(details)) {
      if (field !== "contributors" && field !== "fieldContributors")
        Object.assign(fields, captureFieldContributors(details, field));
    }
  }
  // Stored values retain their captured owners even when a nearby resolver has a different title.
  for (const field of [
    ...(detailsName ? [] : ["name"]),
    "coordinates",
    ...(saved.address ? ["address"] : []),
  ]) {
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
    name: detailsName || saved.name,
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
  renderFooter,
}: {
  places: T[];
  onSelect: (place: T) => void;
  /** The note and the menu of a row, for the owner of the list only. */
  renderFooter?: (place: T) => ReactNode;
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
  const distanceReference = useMemo(
    () =>
      resolveDistanceReference({
        anchor: null,
        searchBbox: null,
        userLocation,
      }),
    [userLocation],
  );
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
          const openingHoursNow = details?.openingHoursInfo || details?.openingHours ? now : 0;
          return (
            <SavedListRow
              saved={row.saved}
              basePlace={row.place}
              rowKey={row.key}
              details={details}
              openingHoursNow={openingHoursNow}
              distanceReference={distanceReference}
              onSelect={onSelect}
              renderFooter={renderFooter}
            />
          );
        }}
      />
    </Box>
  );
}

interface SavedListRowProps<T extends ReceivedPlace> {
  saved: T;
  basePlace: Place;
  rowKey: string;
  details: Place | null | undefined;
  openingHoursNow: number;
  distanceReference: DistanceReference | null;
  onSelect: (place: T) => void;
  renderFooter?: (place: T) => ReactNode;
}

const SavedListRow = memo(function SavedListRow<T extends ReceivedPlace>({
  saved,
  basePlace,
  rowKey,
  details,
  openingHoursNow,
  distanceReference,
  onSelect,
  renderFooter,
}: SavedListRowProps<T>) {
  const hasStoredName = Boolean(saved.name.trim());
  const place = useMemo(
    () => rowPlace(basePlace, hasStoredName, details, openingHoursNow),
    [basePlace, hasStoredName, details, openingHoursNow],
  );
  const summary = useMemo(
    () => (details?.photos?.[0] ? { id: place.id, photo: details.photos[0] } : undefined),
    [details, place.id],
  );
  const handleSelect = useCallback(() => onSelect(saved), [onSelect, saved]);
  const footer = useMemo(() => renderFooter?.(saved), [renderFooter, saved]);

  return (
    <Box data-saved-place-id={saved.id} data-saved-place-key={rowKey}>
      <PlaceResultRow
        place={place}
        summary={summary}
        onSelect={handleSelect}
        distanceReference={distanceReference}
        footer={footer}
      />
    </Box>
  );
}) as <T extends ReceivedPlace>(props: SavedListRowProps<T>) => ReactNode;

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
