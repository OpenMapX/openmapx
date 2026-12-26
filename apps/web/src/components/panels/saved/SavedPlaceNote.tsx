"use client";

import EditNoteOutlinedIcon from "@mui/icons-material/EditNoteOutlined";
import EditOutlinedIcon from "@mui/icons-material/EditOutlined";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import IconButton from "@mui/material/IconButton";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import type { SavedPlace } from "@openmapx/core";
import { useTranslations } from "next-intl";
import type React from "react";
import { memo, useCallback, useState, useSyncExternalStore } from "react";

type NoteRowMode = "idle" | "editing" | "refocus";

/**
 * Coordinates single-open note editing across a saved list without storing
 * active-row or draft-text state in the parent list component. Only the rows
 * whose editing or focus state changes are notified.
 */
export interface NoteEditCoordinator {
  subscribe(placeId: string, listener: () => void): () => void;
  getMode(listId: string, placeId: string): NoteRowMode;
  open(listId: string, placeId: string): void;
  markDirty(listId: string, placeId: string): void;
  getActiveToken(listId: string, placeId: string): symbol | null;
  closeIfTokenMatches(listId: string, placeId: string, token: symbol): void;
  close(listId: string, placeId: string, returnFocus: boolean): void;
}

export function createNoteEditCoordinator(): NoteEditCoordinator {
  let currentListId: string | null = null;
  let editingPlaceId: string | null = null;
  let activeSessionToken: symbol | null = null;
  let returnFocusPlaceId: string | null = null;
  const listeners = new Map<string, Set<() => void>>();

  const notify = (ids: Array<string | null>) => {
    const notified = new Set<string>();
    for (const id of ids) {
      if (!id || notified.has(id)) continue;
      notified.add(id);
      const set = listeners.get(id);
      if (!set) continue;
      for (const listener of set) listener();
    }
  };

  return {
    subscribe(placeId, listener) {
      let set = listeners.get(placeId);
      if (!set) {
        set = new Set();
        listeners.set(placeId, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(placeId);
      };
    },
    getMode(listId, placeId) {
      if (currentListId !== listId) return "idle";
      if (editingPlaceId === placeId) return "editing";
      if (returnFocusPlaceId === placeId) return "refocus";
      return "idle";
    },
    open(listId, placeId) {
      const prevEditing = editingPlaceId;
      const prevFocus = returnFocusPlaceId;
      currentListId = listId;
      editingPlaceId = placeId;
      activeSessionToken = Symbol("note-edit");
      returnFocusPlaceId = null;
      notify([prevEditing, prevFocus, placeId]);
    },
    markDirty(listId, placeId) {
      if (currentListId !== listId || editingPlaceId !== placeId) return;
      // Advance snapshot identity without notifying listeners so typing stays O(1).
      activeSessionToken = Symbol("note-edit");
    },
    getActiveToken(listId, placeId) {
      if (currentListId !== listId || editingPlaceId !== placeId) return null;
      return activeSessionToken;
    },
    closeIfTokenMatches(listId, placeId, token) {
      if (currentListId !== listId || editingPlaceId !== placeId || activeSessionToken !== token) {
        return;
      }
      editingPlaceId = null;
      activeSessionToken = null;
      returnFocusPlaceId = null;
      notify([placeId]);
    },
    close(listId, placeId, returnFocus) {
      if (currentListId !== listId || editingPlaceId !== placeId) return;
      const prevFocus = returnFocusPlaceId;
      editingPlaceId = null;
      activeSessionToken = null;
      returnFocusPlaceId = returnFocus ? placeId : null;
      notify([prevFocus, placeId]);
    },
  };
}

function SavedPlaceNoteEditor({
  listId,
  placeId,
  initialNote,
  coordinator,
  onSave,
}: {
  listId: string;
  placeId: string;
  initialNote: string;
  coordinator: NoteEditCoordinator;
  onSave: (placeId: string, note: string | null, onSuccess: () => void) => void;
}) {
  const t = useTranslations("saved");
  const [value, setValue] = useState(initialNote);

  const submit = () => {
    const submittedToken = coordinator.getActiveToken(listId, placeId);
    if (!submittedToken) return;
    const trimmed = value.trim();
    onSave(placeId, trimmed || null, () => {
      coordinator.closeIfTokenMatches(listId, placeId, submittedToken);
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      // The key belongs to the input method, for example to confirm a word; the panel ignores it too.
      e.stopPropagation();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    } else if (e.key === "Escape") {
      // Ends the edit only; the panel stays open.
      e.preventDefault();
      coordinator.close(listId, placeId, true);
    }
  };

  return (
    <TextField
      fullWidth
      multiline
      maxRows={8}
      size="small"
      placeholder={t("note")}
      value={value}
      onChange={(e) => {
        coordinator.markDirty(listId, placeId);
        setValue(e.target.value);
      }}
      onBlur={submit}
      onKeyDown={handleKeyDown}
      autoFocus
      sx={{ mt: 0.5 }}
    />
  );
}

export const SavedPlaceNote = memo(function SavedPlaceNote({
  listId,
  place,
  coordinator,
  onSave,
}: {
  listId: string;
  place: SavedPlace;
  coordinator: NoteEditCoordinator;
  onSave: (placeId: string, note: string | null, onSuccess: () => void) => void;
}) {
  const t = useTranslations("saved");
  const subscribe = useCallback(
    (listener: () => void) => coordinator.subscribe(place.id, listener),
    [coordinator, place.id],
  );
  const getSnapshot = useCallback(
    () => coordinator.getMode(listId, place.id),
    [coordinator, listId, place.id],
  );
  const mode = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const handleStartEdit = (e: React.MouseEvent) => {
    e.stopPropagation();
    coordinator.open(listId, place.id);
  };

  if (mode === "editing") {
    return (
      <SavedPlaceNoteEditor
        listId={listId}
        placeId={place.id}
        initialNote={place.note ?? ""}
        coordinator={coordinator}
        onSave={onSave}
      />
    );
  }

  const autoFocusButton = mode === "refocus";

  if (place.note) {
    return (
      <Box sx={{ display: "flex", alignItems: "flex-start", gap: 0.5 }}>
        <Typography
          variant="caption"
          sx={{
            color: "text.secondary",
            flex: 1,
            minWidth: 0,
            pt: 0.25,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
        >
          {place.note}
        </Typography>
        <IconButton
          size="small"
          aria-label={t("editNote")}
          autoFocus={autoFocusButton}
          onClick={handleStartEdit}
        >
          <EditOutlinedIcon fontSize="inline" />
        </IconButton>
      </Box>
    );
  }

  return (
    <Button
      size="small"
      startIcon={<EditNoteOutlinedIcon />}
      autoFocus={autoFocusButton}
      onClick={handleStartEdit}
      sx={{ ml: -1 }}
    >
      {t("addNote")}
    </Button>
  );
});
