"use client";

import AddIcon from "@mui/icons-material/Add";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import TextField from "@mui/material/TextField";
import { CALLER_SHOWS_ERRORS, MAX_SAVED_NAME_LENGTH, useCreateList } from "@openmapx/core";
import { useTranslations } from "next-intl";
import type React from "react";
import { useRef, useState } from "react";
import { useManagedTimeout } from "@/hooks/useTimers";
import { type SavedWriteError, savedWriteError } from "@/lib/savedWriteError";

/** The "New list" button of a dialog that asks for a list. It turns into a field for the name. */
export function NewListField({
  onCreated,
  onError,
  disabled,
}: {
  onCreated: (listId: string, name: string) => void;
  /** Called with null when another attempt starts. */
  onError: (error: SavedWriteError | null) => void;
  disabled?: boolean;
}) {
  const t = useTranslations("saved");
  const createListMutation = useCreateList(CALLER_SHOWS_ERRORS);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const focusTimer = useManagedTimeout();

  const handleStart = () => {
    setCreating(true);
    setNewName("");
    focusTimer.schedule(() => inputRef.current?.focus(), 50);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || createListMutation.isPending) return;
    onError(null);
    // A promise, because the callbacks of `mutate` are dropped when the dialog closes meanwhile.
    createListMutation.mutateAsync({ name: trimmed }).then(
      (newList) => {
        setCreating(false);
        onCreated(newList.id, newList.name);
      },
      (error) => onError(savedWriteError(error)),
    );
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "Escape") return;
    // Leaves the name field only; the dialog stays open.
    e.stopPropagation();
    setCreating(false);
    focusTimer.schedule(() => buttonRef.current?.focus(), 50);
  };

  return creating ? (
    <Box component="form" onSubmit={handleSubmit} sx={{ display: "flex", gap: 1, mt: 1.5 }}>
      <TextField
        inputRef={inputRef}
        fullWidth
        size="small"
        placeholder={t("enterListName")}
        value={newName}
        onChange={(e) => setNewName(e.target.value)}
        onKeyDown={handleKeyDown}
        slotProps={{ htmlInput: { maxLength: MAX_SAVED_NAME_LENGTH } }}
      />
      <Button
        type="submit"
        variant="contained"
        disabled={!newName.trim() || createListMutation.isPending}
      >
        {t("createListAction")}
      </Button>
    </Box>
  ) : (
    <Button
      ref={buttonRef}
      fullWidth
      startIcon={<AddIcon />}
      onClick={handleStart}
      disabled={disabled}
      variant="tonal"
      sx={{ mt: 1.5 }}
    >
      {t("createNewList")}
    </Button>
  );
}
