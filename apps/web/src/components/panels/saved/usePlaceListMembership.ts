"use client";

import {
  CALLER_SHOWS_ERRORS,
  expectedOwner,
  matchesSavedPlace,
  type Place,
  type SavedPlace,
  savedCheckKey,
  savedPlaceIds,
  savedPlaceKey,
  useIsSaved,
  useRemovePlace,
  useSavedOwner,
  useSavePlace,
} from "@openmapx/core";
import { captureSavedPlaceContributors } from "@openmapx/core/saved-place-contributors";
import { listSavedListPlaces, unwrapSavedResponse } from "@openmapx/core/saved-places-sdk";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { haptics } from "@/lib/haptics";
import { type SavedWriteError, savedWriteError } from "@/lib/savedWriteError";

interface PendingMembershipOp {
  placeId: string;
  listId: string;
  desired: boolean;
  /** The dialog session in which the list was last ticked or unticked. */
  session: number;
  present: boolean;
  /** The saved entry, as it was when this hook wrote or read it. */
  saved: Pick<SavedPlace, "id" | "listId" | "note"> | null;
  running: boolean;
}

interface NoteQuestion {
  /** The saved entry whose note would be lost. */
  entry: SavedPlace;
  answer: (remove: boolean) => void;
}

/**
 * Serializes per-list save/remove mutations for a place while reconciling
 * optimistic checkbox state with server membership queries. Leaving a list deletes
 * the note written there, so the caller asks `noteQuestion` first.
 */
export function usePlaceListMembership(
  open: boolean,
  place: Place,
  onWriteError: (error: SavedWriteError | null) => void,
) {
  const owner = useSavedOwner();
  // Session-local places store no id; they are matched by their coordinates.
  const placeKey = savedPlaceKey(place);
  const { data: savedInListIds } = useIsSaved(open ? placeKey : null, place.ids);

  const savePlaceMutation = useSavePlace(CALLER_SHOWS_ERRORS);
  const removePlaceMutation = useRemovePlace(CALLER_SHOWS_ERRORS);

  const [checkedLists, setCheckedLists] = useState<Set<string>>(new Set());
  const queryClient = useQueryClient();
  const operations = useRef(new Map<string, PendingMembershipOp>());
  const [noteQuestions, setNoteQuestions] = useState<NoteQuestion[]>([]);
  const openQuestions = useRef<NoteQuestion[]>([]);
  const dialogSession = useRef(0);
  const displayedPlace = useRef(placeKey);
  displayedPlace.current = placeKey;
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const mayLoseNote = useCallback(
    (entry: SavedPlace) =>
      new Promise<boolean>((resolve) => {
        const question: NoteQuestion = {
          entry,
          answer: (remove) => {
            openQuestions.current = openQuestions.current.filter((other) => other !== question);
            if (mounted.current) setNoteQuestions(openQuestions.current);
            resolve(remove);
          },
        };
        openQuestions.current = [...openQuestions.current, question];
        setNoteQuestions(openQuestions.current);
      }),
    [],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: a session ends with the dialog and place it was opened for
  useEffect(
    () => () => {
      dialogSession.current += 1;
      for (const question of openQuestions.current) question.answer(false);
    },
    [open, placeKey],
  );

  useEffect(() => {
    const checked = new Set(savedInListIds ?? []);
    for (const [key, operation] of operations.current) {
      if (operation.placeId !== placeKey) continue;
      if (!operation.running && checked.has(operation.listId) === operation.desired) {
        operations.current.delete(key);
      } else if (operation.desired) checked.add(operation.listId);
      else checked.delete(operation.listId);
    }
    setCheckedLists(checked);
  }, [savedInListIds, placeKey]);

  const setMembership = useCallback(
    (listId: string, desired: boolean) => {
      const capturedPlace = place;
      const capturedKey = placeKey;
      const key = JSON.stringify([capturedKey, listId]);
      let operation = operations.current.get(key);
      if (!operation) {
        operation = {
          placeId: capturedKey,
          listId,
          desired,
          session: dialogSession.current,
          present: checkedLists.has(listId),
          saved: null,
          running: false,
        };
        operations.current.set(key, operation);
      }
      operation.desired = desired;
      operation.session = dialogSession.current;
      const updateCheckbox = (checked: boolean) => {
        if (!mounted.current || displayedPlace.current !== capturedKey) return;
        setCheckedLists((previous) => {
          const next = new Set(previous);
          if (checked) next.add(listId);
          else next.delete(listId);
          return next;
        });
      };
      updateCheckbox(desired);
      if (operation.running) return;
      operation.running = true;
      const current = operation;
      void (async () => {
        try {
          while (true) {
            while (current.present !== current.desired) {
              if (current.desired) {
                current.saved = await savePlaceMutation.mutateAsync({
                  listId,
                  name: capturedPlace.name,
                  address: capturedPlace.address || null,
                  lat: capturedPlace.coordinates[1],
                  lng: capturedPlace.coordinates[0],
                  ...savedPlaceIds(capturedPlace),
                  fieldContributors: captureSavedPlaceContributors(capturedPlace),
                });
                current.present = true;
              } else {
                if (!current.saved) {
                  const response = unwrapSavedResponse(
                    await listSavedListPlaces(listId, expectedOwner(owner)),
                  );
                  const matches = response.places.filter((p) =>
                    matchesSavedPlace(capturedPlace, p),
                  );
                  const exact = matches.filter((p) => p.placeId === capturedKey);
                  const candidates = exact.length ? exact : matches;
                  if (candidates.length > 1) throw new Error("Ambiguous saved place");
                  const entry = candidates[0];
                  if (!entry) {
                    current.present = false;
                    continue;
                  }
                  // A reselect while resolving an existing row needs no deletion.
                  if (current.desired) continue;
                  // Nobody is left to ask once the dialog has closed, so the note stays.
                  const canAsk = current.session === dialogSession.current;
                  if (entry.note && !(canAsk && (await mayLoseNote(entry)))) {
                    current.desired = true;
                    updateCheckbox(true);
                    continue;
                  }
                  current.saved = entry;
                }
                try {
                  await removePlaceMutation.mutateAsync(current.saved);
                  current.present = false;
                } catch (error) {
                  // Moved or given another note meanwhile: read it again, and ask again.
                  if (savedWriteError(error).key !== "placeChanged") throw error;
                }
                current.saved = null;
              }
            }
            // Discard any membership response captured between the serialized writes.
            await queryClient.cancelQueries({
              queryKey: savedCheckKey(owner, capturedKey, capturedPlace.ids),
              exact: true,
            });
            if (current.present !== current.desired) continue;
            queryClient.setQueryData<string[]>(
              savedCheckKey(owner, capturedKey, capturedPlace.ids),
              (previous) => {
                const next = new Set(previous ?? []);
                if (current.present) next.add(listId);
                else next.delete(listId);
                return [...next];
              },
            );
            // Retire intent explicitly: structural sharing can suppress the
            // membership effect when the final server result is unchanged.
            operations.current.delete(key);
            break;
          }
        } catch (error) {
          operations.current.delete(key);
          updateCheckbox(current.present);
          if (mounted.current && displayedPlace.current === capturedKey)
            onWriteError(savedWriteError(error));
        } finally {
          current.running = false;
          void queryClient.invalidateQueries({
            queryKey: savedCheckKey(owner, capturedKey, capturedPlace.ids),
            exact: true,
          });
        }
      })();
    },
    [
      owner,
      checkedLists,
      place,
      placeKey,
      queryClient,
      savePlaceMutation,
      removePlaceMutation,
      onWriteError,
      mayLoseNote,
    ],
  );

  const handleToggle = useCallback(
    (listId: string) => {
      const pending = operations.current.get(JSON.stringify([placeKey, listId]));
      const desired = !(pending?.desired ?? checkedLists.has(listId));
      onWriteError(null);
      if (desired) haptics.success();
      setMembership(listId, desired);
    },
    [placeKey, checkedLists, setMembership, onWriteError],
  );

  return { checkedLists, setMembership, handleToggle, noteQuestion: noteQuestions[0] ?? null };
}
