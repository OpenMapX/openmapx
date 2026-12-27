"use client";

import Box from "@mui/material/Box";
import type { PersonalTimelineDayV1 } from "@openmapx/core";
import { usePersonalTimelineStore } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { memo, type RefObject, useCallback, useMemo, useRef } from "react";
import { type TimelineEntry, TimelineEntryRow } from "./TimelineEntryRow";
import { useTimelineEntryScroll } from "./useTimelineEntryScroll";

function TimelineEntryScrollSync({
  entryElements,
  selectionFromList,
}: {
  entryElements: RefObject<Map<string, HTMLButtonElement>>;
  selectionFromList: RefObject<string | null>;
}) {
  const selectedEntryId = usePersonalTimelineStore((state) => state.selectedEntryId);
  useTimelineEntryScroll(selectedEntryId, entryElements, selectionFromList);
  return null;
}

const ConnectedTimelineEntryRow = memo(function ConnectedTimelineEntryRow({
  entry,
  before,
  after,
  divider,
  date,
  timeZone,
  onRegisterElement,
  onSelectEntry,
}: {
  entry: TimelineEntry;
  before?: TimelineEntry;
  after?: TimelineEntry;
  divider: boolean;
  date: string;
  timeZone: string;
  onRegisterElement: (id: string, element: HTMLButtonElement | null) => void;
  onSelectEntry: (id: string) => void;
}) {
  const selected = usePersonalTimelineStore((state) => state.selectedEntryId === entry.id);
  const elementRef = useCallback(
    (element: HTMLButtonElement | null) => onRegisterElement(entry.id, element),
    [entry.id, onRegisterElement],
  );
  const handleSelect = useCallback(() => onSelectEntry(entry.id), [entry.id, onSelectEntry]);

  return (
    <TimelineEntryRow
      entry={entry}
      before={before}
      after={after}
      divider={divider}
      date={date}
      timeZone={timeZone}
      selected={selected}
      elementRef={elementRef}
      onSelect={handleSelect}
    />
  );
});

export function TimelineEntryList({ day }: { day: PersonalTimelineDayV1 }) {
  const t = useTranslations("timeline");
  const selectEntry = usePersonalTimelineStore((state) => state.selectEntry);
  const entryElements = useRef(new Map<string, HTMLButtonElement>());
  const selectionFromList = useRef<string | null>(null);
  const entries = useMemo(
    () => [...day.entries].sort((left, right) => left.startedAt.localeCompare(right.startedAt)),
    [day.entries],
  );

  const handleRegisterElement = useCallback((id: string, element: HTMLButtonElement | null) => {
    if (element) entryElements.current.set(id, element);
    else entryElements.current.delete(id);
  }, []);

  const handleSelectEntry = useCallback(
    (id: string) => {
      selectionFromList.current = id;
      selectEntry(id);
    },
    [selectEntry],
  );

  return (
    <Box component="ul" aria-label={t("entriesAriaLabel")} sx={{ listStyle: "none", p: 0, m: 0 }}>
      <TimelineEntryScrollSync
        entryElements={entryElements}
        selectionFromList={selectionFromList}
      />
      {entries.map((entry, index) => (
        <Box component="li" key={entry.id} sx={{ minWidth: 0 }}>
          <ConnectedTimelineEntryRow
            entry={entry}
            before={entries[index - 1]}
            after={entries[index + 1]}
            // A rule above each place, as between the stops of a trip.
            divider={index > 0 && entry.type === "visit"}
            date={day.date}
            timeZone={day.timeZone}
            onRegisterElement={handleRegisterElement}
            onSelectEntry={handleSelectEntry}
          />
        </Box>
      ))}
    </Box>
  );
}
