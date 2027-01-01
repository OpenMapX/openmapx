"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import type { ConditionsDecision } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { type ReactNode, useId, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import {
  type ConditionsAdmin,
  type LostAnswer,
  useConditionsAction,
} from "@/lib/admin/conditionsAdmin";
import { LostAnswerAlert } from "./LostAnswer";

export interface ConditionsActionRequest {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  risky?: boolean;
  /**
   * Does it and returns what to say about it. `given` is what every request
   * that decides something carries: why, and the name it is found by.
   */
  run: (admin: ConditionsAdmin, given: { reason: string; request: string }) => Promise<string>;
  /** What to say about it by its record, where the answer was lost. */
  found: (decision: ConditionsDecision) => string;
  /** False for what usually leaves no record, such as a check that found nothing new. */
  recorded?: false;
  onDone?: () => void;
}

/** Asks why, for an action that needs no preview, and does it. The service records the reason. */
export function ReasonDialog({
  request,
  onClose,
  onDone,
}: {
  request: ConditionsActionRequest;
  /** With the attempt whose outcome is still unknown, if there is one. */
  onClose: (lost: LostAnswer | null) => void;
  onDone: (message: string) => void;
}) {
  const t = useTranslations("adminConditions");
  const common = useTranslations("common");
  const messageId = useId();
  const [reason, setReason] = useState("");
  const { admin, pending, error, lost, open, run, lookUp } = useConditionsAction();
  const settle = (message: string | undefined) => {
    if (message === undefined) return;
    request.onDone?.();
    onDone(message);
    onClose(null);
  };
  const confirm = async () =>
    settle(await run((name) => request.run(admin, { reason: reason.trim(), request: name })));
  const close = () => onClose(lost);
  return (
    <Dialog
      open
      onClose={close}
      busy={pending}
      maxWidth="sm"
      fullWidth
      aria-describedby={messageId}
    >
      <DialogTitle>{request.title}</DialogTitle>
      <DialogContent>
        <Stack sx={{ gap: 2 }}>
          <Typography id={messageId} variant="body2" component="div">
            {request.message}
          </Typography>
          <TextField
            required
            autoFocus
            multiline
            label={t("reason")}
            helperText={t("reasonHelp")}
            value={reason}
            disabled={pending || open}
            onChange={(event) => setReason(event.target.value)}
            slotProps={{ htmlInput: { maxLength: 1000 } }}
          />
          {lost ? (
            <LostAnswerAlert
              lost={lost}
              recorded={request.recorded}
              pending={pending}
              failed={error !== null}
              onLookUp={() => void lookUp(request.found).then(settle)}
            />
          ) : (
            error && <Alert severity="error">{error}</Alert>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={pending}>
          {common(open ? "close" : "cancel")}
        </Button>
        <Button
          variant="contained"
          color={request.risky ? "error" : "primary"}
          disabled={pending || open || !reason.trim()}
          onClick={() => void confirm()}
          startIcon={pending ? <CircularProgress size={16} color="inherit" /> : undefined}
        >
          {request.confirmLabel}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
