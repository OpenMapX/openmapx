"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import DialogContent from "@mui/material/DialogContent";
import Typography from "@mui/material/Typography";
import {
  CALLER_SHOWS_ERRORS,
  type SavedPlace,
  useCreateList,
  useSavedLists,
  useUpdatePlace,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ClickableRow } from "@/components/ui/ClickableRow";
import Dialog from "@/components/ui/Dialog";
import { DialogHeader } from "@/components/ui/DialogHeader";
import { QueryState } from "@/components/ui/QueryState";
import { resolveListIcon } from "@/lib/listIcon";
import { savedPlaceName } from "@/lib/openSavedPlace";
import { type SavedWriteError, savedWriteError } from "@/lib/savedWriteError";
import { NewListField } from "./NewListField";
import { useSavedListName } from "./useSavedListName";

/** Asks which other list a saved place goes to. Choosing one moves it, with its note. */
export function MovePlaceDialog({
  place,
  onClose,
  onMoved,
}: {
  place: SavedPlace;
  onClose: () => void;
  onMoved: (listName: string) => void;
}) {
  const t = useTranslations("saved");
  const resolveListName = useSavedListName();
  const listsQuery = useSavedLists();
  const createList = useCreateList(CALLER_SHOWS_ERRORS);
  const updatePlace = useUpdatePlace(CALLER_SHOWS_ERRORS);
  // A new list moves the place as soon as it exists, so nothing else may be chosen until then.
  const isPending = createList.isPending || updatePlace.isPending;
  const [writeError, setWriteError] = useState<SavedWriteError | null>(null);

  const moveTo = (listId: string, name: string) => {
    setWriteError(null);
    updatePlace.mutate(
      { id: place.id, listId },
      {
        onSuccess: () => {
          onClose();
          onMoved(resolveListName(name));
        },
        onError: (error) => setWriteError(savedWriteError(error)),
      },
    );
  };

  return (
    <Dialog open onClose={onClose} busy={isPending} maxWidth="xs" fullWidth>
      <DialogHeader
        title={t("movePlaceTitle", { name: savedPlaceName(place) })}
        onClose={onClose}
        closeDisabled={isPending}
      />
      <DialogContent>
        <QueryState query={listsQuery}>
          {(lists) => (
            <>
              {lists
                .filter((list) => list.id !== place.listId)
                .map((list) => (
                  <ClickableRow
                    key={list.id}
                    disabled={isPending}
                    onClick={() => moveTo(list.id, list.name)}
                    sx={{ gap: 1.5, px: 1, py: 1.25, "&:hover": { bgcolor: "action.hover" } }}
                  >
                    {/* An emoji and a symbol differ in width; the names still line up. */}
                    <Box
                      sx={{ display: "flex", justifyContent: "center", width: 24, flexShrink: 0 }}
                    >
                      {resolveListIcon(list.icon, 20)}
                    </Box>
                    <Typography variant="body2" noWrap sx={{ fontWeight: 500 }}>
                      {resolveListName(list.name)}
                    </Typography>
                  </ClickableRow>
                ))}
              <NewListField
                createList={createList}
                onCreated={moveTo}
                onError={setWriteError}
                disabled={isPending}
              />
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
