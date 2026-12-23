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
  MAX_SAVED_NAME_LENGTH,
  useSaveJourney,
} from "@openmapx/core";
import type { UnavailableJourney } from "@openmapx/core/saved-places-sdk";
import { useTranslations } from "next-intl";
import { useState } from "react";
import Dialog from "@/components/ui/Dialog";

import { TripPreview } from "./TripPreview";

export type TripAction =
  | { kind: "save"; intent: JourneyIntent }
  | { kind: "rename" | "delete"; id: string; name: string }
  | ({ kind: "removeUnavailable"; number: number } & UnavailableJourney);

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
  const [name, setName] = useState("name" in action ? action.name : "");
  const write = useSaveJourney(CALLER_SHOWS_ERRORS);
  const deleting = action.kind === "delete" || action.kind === "removeUnavailable";
  const title = t(action.kind === "save" ? "saveTrip" : deleting ? "deleteTrip" : "renameTrip");
  const submit = () => {
    const trip =
      action.kind === "save"
        ? { name: name.trim(), intent: action.intent }
        : action.kind === "removeUnavailable"
          ? { id: action.id, state: action.state }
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
            {action.kind === "removeUnavailable"
              ? t("removeUnavailableConfirm", { number: action.number })
              : t("deleteTripConfirm", { name: action.name })}
          </DialogContentText>
        ) : (
          <TextField
            autoFocus
            fullWidth
            margin="dense"
            label={t("tripName")}
            value={name}
            onChange={(event) => setName(event.target.value)}
            slotProps={{ htmlInput: { maxLength: MAX_SAVED_NAME_LENGTH } }}
          />
        )}
        {action.kind === "save" && <TripPreview intent={action.intent} />}
        {write.isError && (
          <Alert severity="error">
            {isApiClientError(write.error) && write.error.status === 409
              ? t(action.kind === "save" ? "tripLimit" : "tripChanged")
              : tc("actionFailed")}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{tc("cancel")}</Button>
        <Button
          variant="contained"
          color={deleting ? "error" : "primary"}
          disabled={write.isPending || (!deleting && !name.trim())}
          onClick={submit}
        >
          {title}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
