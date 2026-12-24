"use client";

import AddIcon from "@mui/icons-material/Add";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import DialogContent from "@mui/material/DialogContent";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import type { Place } from "@openmapx/core";
import {
  CALLER_SHOWS_ERRORS,
  MAX_SAVED_NAME_LENGTH,
  useCreateList,
  useSavedLists,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { DialogHeader } from "@/components/ui/DialogHeader";
import { EmptyState } from "@/components/ui/EmptyState";
import { QueryState } from "@/components/ui/QueryState";
import { useManagedTimeout } from "@/hooks/useTimers";
import { BRAND, RADIUS } from "@/integration-api/runtime/theme";
import { resolveListIcon } from "@/lib/listIcon";
import { type SavedWriteError, savedWriteError } from "@/lib/savedWriteError";
import { usePlaceListMembership } from "./usePlaceListMembership";
import { useSavedListName } from "./useSavedListName";

interface Props {
  open: boolean;
  onClose: () => void;
  place: Place;
}

export function SavePlaceDialog({ open, onClose, place }: Props) {
  const t = useTranslations("saved");
  const resolveListName = useSavedListName();

  const listsQuery = useSavedLists();
  const createListMutation = useCreateList(CALLER_SHOWS_ERRORS);

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [writeError, setWriteError] = useState<SavedWriteError | null>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const focusTimer = useManagedTimeout();

  const { checkedLists, setMembership, handleToggle } = usePlaceListMembership(
    open,
    place,
    setWriteError,
  );

  const handleCreateStart = () => {
    setCreating(true);
    setNewName("");
    focusTimer.schedule(() => createInputRef.current?.focus(), 50);
  };

  const handleCreateSubmit = () => {
    const trimmed = newName.trim();
    if (!trimmed) {
      setCreating(false);
      return;
    }
    setWriteError(null);
    createListMutation.mutate(
      { name: trimmed },
      {
        onSuccess: (newList) => {
          setCreating(false);
          setMembership(newList.id, true);
        },
        onError: (error) => setWriteError(savedWriteError(error)),
      },
    );
  };

  const handleCreateKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      handleCreateSubmit();
    } else if (e.key === "Escape") {
      // Leaves the name field only; the dialog stays open.
      e.stopPropagation();
      setCreating(false);
      focusTimer.schedule(() => createButtonRef.current?.focus(), 50);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth>
      <DialogHeader title={t("saveTo")} onClose={onClose} />
      <DialogContent>
        <QueryState query={listsQuery}>
          {(lists) => (
            <>
              {!lists.length && <EmptyState title={t("emptyLists")} />}
              {lists.map((list) => (
                <Box
                  key={list.id}
                  component="label"
                  sx={{
                    display: "flex",
                    alignItems: "center",
                    gap: 1,
                    py: 0.75,
                    cursor: "pointer",
                    borderRadius: RADIUS.field,
                    "&:hover": { bgcolor: "action.hover" },
                  }}
                >
                  <Checkbox
                    checked={checkedLists.has(list.id)}
                    onChange={() => handleToggle(list.id)}
                    sx={{
                      color: "text.secondary",
                      "&.Mui-checked": { color: BRAND },
                    }}
                    size="small"
                  />
                  {resolveListIcon(list.icon, 20)}
                  <Typography
                    variant="body2"
                    sx={{
                      fontWeight: 500,
                    }}
                  >
                    {resolveListName(list.name)}
                  </Typography>
                </Box>
              ))}

              {creating ? (
                <TextField
                  inputRef={createInputRef}
                  fullWidth
                  size="small"
                  placeholder={t("enterListName")}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  onBlur={handleCreateSubmit}
                  onKeyDown={handleCreateKeyDown}
                  slotProps={{ htmlInput: { maxLength: MAX_SAVED_NAME_LENGTH } }}
                  sx={{ mt: 1.5 }}
                />
              ) : (
                <Button
                  ref={createButtonRef}
                  fullWidth
                  startIcon={<AddIcon />}
                  onClick={handleCreateStart}
                  variant="tonal"
                  sx={{ mt: 1.5 }}
                >
                  {t("createNewList")}
                </Button>
              )}
              {writeError && (
                <Alert severity="error" sx={{ mt: 1.5 }} onClose={() => setWriteError(null)}>
                  {t(writeError.key, writeError.values)}
                </Alert>
              )}
            </>
          )}
        </QueryState>
      </DialogContent>
    </Dialog>
  );
}
