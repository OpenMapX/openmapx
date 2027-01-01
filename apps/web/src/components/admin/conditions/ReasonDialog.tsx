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
import { useTranslations } from "next-intl";
import { type ReactNode, useId, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { type ConditionsAdmin, useConditionsAction } from "@/lib/admin/conditionsAdmin";

export interface ConditionsActionRequest {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  risky?: boolean;
  /** Returns what to say about it once it is done. */
  run: (admin: ConditionsAdmin, reason: string) => Promise<string>;
  onDone?: () => void;
}

/** Asks why, for an action that needs no preview, and does it. The service records the reason. */
export function ReasonDialog({
  request,
  onClose,
  onDone,
}: {
  request: ConditionsActionRequest;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const t = useTranslations("adminConditions");
  const common = useTranslations("common");
  const messageId = useId();
  const [reason, setReason] = useState("");
  const { admin, pending, error, run } = useConditionsAction();
  const confirm = async () => {
    const message = await run(() => request.run(admin, reason.trim()));
    if (message === undefined) return;
    request.onDone?.();
    onDone(message);
    onClose();
  };
  return (
    <Dialog
      open
      onClose={onClose}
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
            disabled={pending}
            onChange={(event) => setReason(event.target.value)}
            slotProps={{ htmlInput: { maxLength: 1000 } }}
          />
          {error && (
            <Alert severity={error.code === "CONDITIONS_UNCERTAIN" ? "warning" : "error"}>
              {error.text}
            </Alert>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={pending}>
          {common("cancel")}
        </Button>
        <Button
          variant="contained"
          color={request.risky ? "error" : "primary"}
          disabled={pending || !reason.trim()}
          onClick={() => void confirm()}
          startIcon={pending ? <CircularProgress size={16} color="inherit" /> : undefined}
        >
          {request.confirmLabel}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
