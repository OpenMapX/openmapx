"use client";

import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import CloseIcon from "@mui/icons-material/Close";
import Box from "@mui/material/Box";
import IconButton from "@mui/material/IconButton";
import { useTranslations } from "next-intl";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { useBackDismiss } from "@/lib/useBackDismiss";
import { useDetailView } from "../detailViews";
import { useDetailScroll } from "../panelScroll";
import { useSearchBarClearance } from "../searchBarClearance";

type PanelDetailHeaderProps =
  | { onBack: () => void; onClose?: never; children: ReactNode }
  | { onClose: () => void; onBack?: never; children: ReactNode };

/**
 * Keeps the keyboard in the panel while a detail view takes the place of the
 * view that opened it: the control that had the focus goes away with its view.
 */
function useDetailFocus() {
  const backRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const back = backRef.current;
    const panel = back?.closest<HTMLElement>('[role="region"]');
    if (!back || !panel) return;
    const focused = document.activeElement;
    if (focused === document.body || focused === panel) back.focus({ preventScroll: true });
    return () => {
      if (panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
    };
  }, []);
  return backRef;
}

/**
 * Back-button header row shared by panel detail views (trip / line / etc.).
 * Renders the exact `display:flex` row + `IconButton` with `tc("back")` aria
 * label that these views hand-rolled, parameterising only the trailing content.
 * The system Back and Escape leave the detail view like the button does, not the
 * panel.
 * A panel that closes rather than steps back passes `onClose` instead, which
 * puts a close button at the end of the row. In a panel that runs under the
 * floating search bar, the header pads itself below it.
 */
export function PanelDetailHeader({ onBack, onClose, children }: PanelDetailHeaderProps) {
  const tc = useTranslations("common");
  const searchBarClearance = useSearchBarClearance();
  const backRef = useDetailFocus();
  const leave = useDetailScroll(Boolean(onBack));
  const back = () => {
    leave();
    onBack?.();
  };
  useBackDismiss(Boolean(onBack), back);
  useDetailView(Boolean(onBack), back);
  return (
    <Box
      sx={{
        display: "flex",
        alignItems: "center",
        gap: 1,
        px: 1,
        pt: searchBarClearance ?? 1.5,
        pb: 1.5,
        borderBottom: "1px solid",
        borderColor: "divider",
      }}
    >
      {onBack && (
        <IconButton ref={backRef} size="small" onClick={back} aria-label={tc("back")}>
          <ArrowBackIcon />
        </IconButton>
      )}
      {children}
      {onClose && (
        <IconButton size="small" onClick={onClose} aria-label={tc("close")}>
          <CloseIcon />
        </IconButton>
      )}
    </Box>
  );
}
