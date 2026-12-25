"use client";

import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import ButtonBase from "@mui/material/ButtonBase";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import type { AttributionDetail, AttributionLogoRef } from "@openmapx/core/attribution";
import { useTranslations } from "next-intl";
import { type ReactNode, type RefObject, useId, useRef, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { useCreditFocus } from "@/hooks/useCreditFocus";
import { RADIUS } from "@/integration-api/runtime/theme";
import { resolveAttributionLogos, useAttributionLogoAssets } from "@/lib/useAttributionLogoAssets";
import { AttributionEntry } from "./AttributionEntry";
import { AttributionLogos } from "./AttributionNotices";

/** The current contributed notices, directly reachable by keyboard, touch and pointer. */
export function AttributionDetails({
  entries,
  label,
  logos = [],
  iconOnly = false,
  compact = false,
  fallbackFocusTarget,
  renderTrigger,
}: {
  entries: readonly AttributionDetail[];
  label?: string;
  logos?: readonly AttributionLogoRef[];
  /** Small map and image captions retain the same named, keyboard-accessible action. */
  iconOnly?: boolean;
  compact?: boolean;
  fallbackFocusTarget?: RefObject<HTMLElement | null>;
  /** The trigger can move between a list and a sheet footer without remounting its dialog. */
  renderTrigger?: (trigger: ReactNode, open: boolean) => ReactNode;
}) {
  const t = useTranslations("footer");
  const tc = useTranslations("common");
  const resolveLogo = useAttributionLogoAssets();
  const hasLogos = resolveAttributionLogos(logos, resolveLogo).length > 0;
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useCreditFocus(open, triggerRef, fallbackFocusTarget);
  const occurrences = new Map<string, number>();
  if (entries.length === 0 && !hasLogos) return null;
  const title = label ?? t("attributions");
  const trigger = (
    <ButtonBase
      type="button"
      ref={triggerRef}
      onClick={(event) => {
        event.stopPropagation();
        event.preventDefault();
        // The modal hides its siblings before its focus trap mounts. Release
        // focus first so Chromium can hide it from assistive technology.
        event.currentTarget.blur();
        setOpen(true);
      }}
      aria-label={title}
      aria-haspopup="dialog"
      aria-expanded={open}
      title={iconOnly ? title : undefined}
      sx={{
        color: "inherit",
        font: "inherit",
        fontWeight: 500,
        lineHeight: "inherit",
        cursor: "pointer",
        display: "inline-flex",
        verticalAlign: "middle",
        gap: 0.5,
        position: "relative",
        // A single map line is 13px plus 2px padding on either side.
        // Enlarge the hit target without pushing the map or sheet up.
        minHeight: compact ? "1.3em" : iconOnly ? 24 : 32,
        "&::after": {
          content: '""',
          position: "absolute",
          inset: compact ? (iconOnly ? "-6px 0 -5px" : "-9px 0 -2px") : iconOnly ? 0 : "-4px 0",
        },
        minWidth: iconOnly || compact ? 24 : 32,
        ...(compact && { flexShrink: 0 }),
        px: iconOnly ? 0.25 : 0.5,
        py: 0,
        borderRadius: RADIUS.field,
        whiteSpace: "nowrap",
        "&:hover": { bgcolor: "action.hover" },
        "&.Mui-focusVisible": {
          outline: "2px solid currentColor",
          outlineOffset: 2,
        },
      }}
    >
      <InfoOutlinedIcon
        sx={{ fontSize: compact && iconOnly ? "1.3em" : "1.15em", flexShrink: 0 }}
      />
      {!iconOnly && title}
    </ButtonBase>
  );
  return (
    <>
      {renderTrigger ? renderTrigger(trigger, open) : trigger}
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        aria-labelledby={titleId}
        fullWidth
        maxWidth="sm"
        disableRestoreFocus
        slotProps={{
          transition: {
            // MUI removes background hiding before calling the child's exit
            // callback. Restore here, once the trigger is accessible again.
            onExited: () => {
              if (!triggerRef.current?.closest('[aria-hidden="true"]'))
                triggerRef.current?.focus({ preventScroll: true });
            },
          },
        }}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <DialogTitle id={titleId} sx={{ fontWeight: 600, pb: 2 }}>
          {title}
        </DialogTitle>
        {hasLogos && (
          <Box sx={{ px: 3, pb: 1 }}>
            <AttributionLogos logos={logos} />
          </Box>
        )}
        <DialogContent dividers sx={{ overflowWrap: "anywhere" }}>
          <Box
            component="ul"
            sx={{
              p: 0,
              m: 0,
              listStyle: "none",
              "& li + li": { mt: 2, pt: 2, borderTop: "1px solid", borderColor: "divider" },
              typography: "body2",
            }}
          >
            {entries.map((entry) => {
              const key = JSON.stringify(entry);
              const index = occurrences.get(key) ?? 0;
              occurrences.set(key, index + 1);
              return (
                <li key={JSON.stringify([key, index])}>
                  <AttributionEntry entry={entry} />
                </li>
              );
            })}
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setOpen(false)}>{tc("close")}</Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
