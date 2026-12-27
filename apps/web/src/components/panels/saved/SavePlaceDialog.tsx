"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Checkbox from "@mui/material/Checkbox";
import DialogContent from "@mui/material/DialogContent";
import Typography from "@mui/material/Typography";
import type { Place } from "@openmapx/core";
import { CALLER_SHOWS_ERRORS, useCreateList, useSavedLists } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import Dialog from "@/components/ui/Dialog";
import { DialogHeader } from "@/components/ui/DialogHeader";
import { EmptyState } from "@/components/ui/EmptyState";
import { QueryState } from "@/components/ui/QueryState";
import { BRAND, RADIUS } from "@/integration-api/runtime/theme";
import { resolveListIcon } from "@/lib/listIcon";
import { savedPlaceName } from "@/lib/openSavedPlace";
import type { SavedWriteError } from "@/lib/savedWriteError";
import { NewListField } from "./NewListField";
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
  const createList = useCreateList(CALLER_SHOWS_ERRORS);
  const [writeError, setWriteError] = useState<SavedWriteError | null>(null);

  const { checkedLists, setMembership, handleToggle, noteQuestion } = usePlaceListMembership(
    open,
    place,
    setWriteError,
  );
  const listOfNote = listsQuery.data?.find((list) => list.id === noteQuestion?.entry.listId);

  return (
    <>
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

                <NewListField
                  createList={createList}
                  onCreated={(listId) => setMembership(listId, true)}
                  onError={setWriteError}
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
      {noteQuestion && (
        <ConfirmDialog
          key={noteQuestion.entry.id}
          open
          title={t("removePlaceTitle", {
            name: savedPlaceName(noteQuestion.entry),
            list: listOfNote ? resolveListName(listOfNote.name) : "",
          })}
          message={t("removePlaceNoteConfirm")}
          confirmLabel={t("removePlaceAction")}
          confirmColor="error"
          onCancel={() => noteQuestion.answer(false)}
          onConfirm={() => noteQuestion.answer(true)}
        />
      )}
    </>
  );
}
