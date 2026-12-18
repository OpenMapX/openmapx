"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogContentText from "@mui/material/DialogContentText";
import DialogTitle from "@mui/material/DialogTitle";
import TextField from "@mui/material/TextField";
import {
  CALLER_SHOWS_ERRORS,
  isApiClientError,
  type JourneyIntent,
  useSaveJourney,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import Dialog from "@/components/ui/Dialog";

type TripAction =
  | { kind: "save"; intent: JourneyIntent }
  | { kind: "rename" | "delete"; id: string; name: string };

export function TripDialog({
  action,
  onClose,
  onSuccess,
}: {
  action: TripAction;
  onClose: () => void;
  onSuccess?: () => void;
}) {
  const t = useTranslations("saved");
  const tc = useTranslations("common");
  const [name, setName] = useState(
    action.kind === "save" ? (action.intent.waypoints.at(-1)?.label ?? "") : action.name,
  );
  const write = useSaveJourney(CALLER_SHOWS_ERRORS);
  const deleting = action.kind === "delete";
  const title = t(action.kind === "save" ? "saveTrip" : deleting ? "deleteTrip" : "renameTrip");
  const submit = () => {
    const trip =
      action.kind === "save"
        ? { name: name.trim(), intent: action.intent }
        : deleting
          ? { id: action.id }
          : { id: action.id, name: name.trim() };
    write.mutate(trip, {
      onSuccess: () => {
        onSuccess?.();
        onClose();
      },
    });
  };
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        {deleting ? (
          <DialogContentText sx={{ overflowWrap: "anywhere" }}>
            {t("deleteTripConfirm", { name: action.name })}
          </DialogContentText>
        ) : (
          <TextField
            autoFocus
            fullWidth
            margin="dense"
            label={t("tripName")}
            value={name}
            onChange={(event) => setName(event.target.value)}
            slotProps={{ htmlInput: { maxLength: 200 } }}
          />
        )}
        {write.isError && (
          <Alert severity="error">
            {isApiClientError(write.error) && write.error.status === 409
              ? t("tripLimit")
              : tc("actionFailed")}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{tc("cancel")}</Button>
        <Button
          variant="contained"
          color={deleting ? "error" : "primary"}
          disabled={write.isPending || !name.trim()}
          onClick={submit}
        >
          {title}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
