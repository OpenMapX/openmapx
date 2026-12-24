"use client";

import MuiDialog, { type DialogProps as MuiDialogProps } from "@mui/material/Dialog";
import { useBackDismiss } from "@/lib/useBackDismiss";

export interface DialogProps extends MuiDialogProps {
  /** While true, nothing closes the dialog: not Escape, not the backdrop and not Back. */
  busy?: boolean;
  /** While true, a question inside the dialog is open, such as "Discard your changes?", and owns Back. */
  asking?: boolean;
}

/**
 * MUI's Dialog, closed by the system Back gesture the way Escape closes it.
 * Use it instead of `@mui/material/Dialog` (lint enforces this): on a phone,
 * Back is how people dismiss a dialog, and without it Back leaves the app.
 */
export default function Dialog({ busy = false, asking = false, onClose, ...props }: DialogProps) {
  useBackDismiss(
    props.open && Boolean(onClose) && !asking,
    () => onClose?.({}, "escapeKeyDown"),
    busy,
  );
  return <MuiDialog {...props} onClose={busy ? undefined : onClose} />;
}
