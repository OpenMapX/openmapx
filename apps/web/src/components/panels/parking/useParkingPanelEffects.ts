"use client";

import { type LngLat, useParkingStore, useSidebarStore } from "@openmapx/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { useManagedTimeout } from "@/hooks/useTimers";

/** Quiet period before a typed note is stored. */
const NOTE_COMMIT_DEBOUNCE_MS = 600;

type UpdateParkedInput =
  | { id: string; note: string | null }
  | { id: string; lat: number; lng: number; address: null };

/**
 * Manages the debounced parking note draft: preserves in-progress edits across
 * refetches, resets on record switch, and flushes any pending edit on unmount.
 */
export function useParkingNoteDraft(
  recordId: string | null,
  storedNote: string,
  onSaveNote: (input: { id: string; note: string | null }) => void,
) {
  const [noteDraft, setNoteDraft] = useState(storedNote);
  const noteTimer = useManagedTimeout();
  // A typed note waiting to be stored, with the record it belongs to.
  const pendingNote = useRef<{ id: string; note: string | null } | null>(null);
  const saveRef = useRef(onSaveNote);
  saveRef.current = onSaveNote;
  // While the field has focus or a typed note is still queued, a refetch can
  // only carry text the user has already typed past, so it must not replace
  // the draft. A different record always replaces it.
  const noteFocused = useRef(false);
  const syncedRecordId = useRef(recordId);

  const cancelPendingNote = useCallback(() => {
    noteTimer.cancel();
    pendingNote.current = null;
  }, [noteTimer]);

  // Clear the pending note first so the timer and unmount cannot both save it.
  const flushPendingNote = useCallback(() => {
    const pending = pendingNote.current;
    cancelPendingNote();
    if (pending) saveRef.current(pending);
  }, [cancelPendingNote]);

  useEffect(() => {
    const switched = syncedRecordId.current !== recordId;
    syncedRecordId.current = recordId;
    const editing = noteFocused.current || pendingNote.current?.id === recordId;
    if (!switched && editing) return;
    setNoteDraft(storedNote);
  }, [recordId, storedNote]);

  // Closing the panel inside the debounce window must not drop the note.
  useEffect(() => flushPendingNote, [flushPendingNote]);

  const commitNote = (id: string, value: string) => {
    setNoteDraft(value);
    if (pendingNote.current && pendingNote.current.id !== id) flushPendingNote();
    pendingNote.current = { id, note: value.trim() === "" ? null : value };
    noteTimer.schedule(flushPendingNote, NOTE_COMMIT_DEBOUNCE_MS);
  };

  return {
    noteDraft,
    commitNote,
    cancelPendingNote,
    onNoteFocus: () => {
      noteFocused.current = true;
    },
    onNoteBlur: () => {
      noteFocused.current = false;
    },
  };
}

/**
 * Closes the panel if the parked record vanishes (e.g. cleared in another tab)
 * and persists coordinates picked from the map.
 */
export function useParkingPanelSync({
  hasLoadedParked,
  recordId,
  pickedCoords,
  onUpdateLocation,
}: {
  hasLoadedParked: boolean;
  recordId: string | null;
  pickedCoords: LngLat | null;
  onUpdateLocation: (input: Extract<UpdateParkedInput, { lat: number }>) => void;
}) {
  // A pin cleared in another tab can disappear while the panel is open.
  useEffect(() => {
    if (hasLoadedParked && recordId === null) useSidebarStore.getState().closeAll();
  }, [hasLoadedParked, recordId]);

  useEffect(() => {
    if (!pickedCoords || !recordId) return;
    const [lng, lat] = pickedCoords;
    // The stored address described the old position, so it is dropped rather
    // than left pointing somewhere the car no longer is.
    onUpdateLocation({ id: recordId, lat, lng, address: null });
    useParkingStore.getState().setPickedCoords(null);
  }, [pickedCoords, recordId, onUpdateLocation]);
}
