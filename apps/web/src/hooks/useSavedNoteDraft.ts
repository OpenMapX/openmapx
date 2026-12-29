import { isSavedPlaceUpdateRejected, useUpdatePlace } from "@openmapx/core";
import { useEffect, useRef, useState } from "react";

/** Follow writes that survive closing or switching editors, without replacing an active draft. */
export function useSavedNoteDraft(
  placeId: string,
  initialNote: string,
  onSaved: (token: symbol) => void,
) {
  const { mutateAsync, noteWrites, discardFailedNotes } = useUpdatePlace(placeId);
  // The list can still contain the old note when returning from another row.
  const [openingWrite] = useState(() => {
    const latest = noteWrites.at(-1);
    if (!latest || (latest.status !== "pending" && latest.status !== "error")) return;
    return { ...latest, onlyWrite: noteWrites.length === 1 };
  });
  const [value, setValue] = useState(openingWrite?.value ?? initialNote);
  // A background refresh must not turn an untouched draft into a write.
  const baseline = useRef<string | null | undefined>(undefined);
  const pending = useRef<{ value: string; token: symbol | null; id?: number } | null>(
    openingWrite?.status === "pending"
      ? { value: openingWrite.value, token: null, id: openingWrite.id }
      : null,
  );
  const previous = openingWrite && noteWrites.find((write) => write.id === openingWrite.id);
  const [original] = useState(initialNote.trim());
  // A queued predecessor could have changed the server value while this
  // editor was closed, even if the latest write was definitely rejected.
  const initialBaseline =
    !openingWrite || (openingWrite.onlyWrite && isSavedPlaceUpdateRejected(previous?.error))
      ? original
      : previous?.status === "success"
        ? previous.value
        : null;
  useEffect(() => {
    if (!openingWrite || previous?.status === "pending") return;
    const save = pending.current;
    if (save?.id !== openingWrite.id) return;
    pending.current = null;
    if (previous?.status === "success" && save.token) onSaved(save.token);
  }, [onSaved, openingWrite, previous]);

  const saveDraft = async (token: symbol) => {
    const trimmed = value.trim();
    if (pending.current?.value === trimmed) {
      pending.current.token = token;
      return;
    }
    // Returning to the original text is a real edit while a save is in flight.
    const confirmed = baseline.current === undefined ? initialBaseline : baseline.current;
    if (!pending.current && trimmed === confirmed) {
      discardFailedNotes();
      onSaved(token);
      return;
    }
    const save = { value: trimmed, token };
    pending.current = save;
    try {
      await mutateAsync({ note: trimmed || null });
      baseline.current = trimmed;
      onSaved(save.token);
    } catch (error) {
      if (!isSavedPlaceUpdateRejected(error)) baseline.current = null;
      // The mutation reports the error. Keep this draft open for another attempt.
    } finally {
      if (pending.current === save) pending.current = null;
    }
  };

  return { value, setValue, saveDraft, discardFailedNotes };
}
