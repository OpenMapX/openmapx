"use client";

import CloseIcon from "@mui/icons-material/Close";
import Box from "@mui/material/Box";
import DialogTitle from "@mui/material/DialogTitle";
import IconButton from "@mui/material/IconButton";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

/**
 * The top of a dialog that people browse rather than answer: its title, which
 * also names the dialog, and a Close button. A dialog that asks one question
 * needs no Close button; use `DialogTitle` and its actions there.
 */
export function DialogHeader({
  title,
  icon,
  actions,
  onClose,
  closeDisabled = false,
}: {
  title: ReactNode;
  icon?: ReactNode;
  /** Buttons before Close. */
  actions?: ReactNode;
  onClose: () => void;
  closeDisabled?: boolean;
}) {
  const t = useTranslations("common");
  return (
    <Box
      sx={{ display: "flex", alignItems: "center", gap: 1, flexShrink: 0, pl: 3, pr: 2, py: 1.5 }}
    >
      {icon && (
        <Box aria-hidden sx={{ display: "flex", color: "text.secondary" }}>
          {icon}
        </Box>
      )}
      <DialogTitle sx={{ flex: 1, minWidth: 0, p: 0 }}>{title}</DialogTitle>
      {actions}
      <IconButton onClick={onClose} disabled={closeDisabled} aria-label={t("close")}>
        <CloseIcon />
      </IconButton>
    </Box>
  );
}
