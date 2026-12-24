"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogContentText from "@mui/material/DialogContentText";
import DialogTitle from "@mui/material/DialogTitle";
import { useTranslations } from "next-intl";
import { type ReactNode, useId } from "react";
import Dialog from "@/components/ui/Dialog";

export interface ConfirmDialogProps {
  open: boolean;
  /** Names what the action is about, such as "Delete “Summer trip”?". */
  title: string;
  /** What is lost or changed, and whether it can be undone. */
  message: ReactNode;
  /** The action itself as a verb, such as "Delete". */
  confirmLabel?: string;
  cancelLabel?: string;
  confirmColor?: "error" | "warning" | "primary";
  /** While the action runs, the dialog stays open and neither button works. */
  loading?: boolean;
  /** Why the action failed; the dialog stays open for another try. */
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Asks before something that cannot be undone. Cancel comes first and has the
 * focus when the action is risky, so neither Enter nor a second tap confirms it.
 */
export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel,
  cancelLabel,
  confirmColor = "primary",
  loading = false,
  error,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const tCommon = useTranslations("common");
  const messageId = useId();
  const risky = confirmColor === "error" || confirmColor === "warning";
  return (
    <Dialog
      aria-describedby={messageId}
      open={open}
      onClose={onCancel}
      busy={loading}
      maxWidth="xs"
      fullWidth
    >
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <DialogContentText id={messageId} component="div" variant="body2">
          {message}
        </DialogContentText>
        {error && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button autoFocus={risky} onClick={onCancel} disabled={loading}>
          {cancelLabel ?? tCommon("cancel")}
        </Button>
        <Button
          variant="contained"
          color={confirmColor}
          onClick={onConfirm}
          disabled={loading}
          startIcon={loading ? <CircularProgress size={16} color="inherit" /> : undefined}
          autoFocus={!risky}
        >
          {confirmLabel ?? tCommon("confirm")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
