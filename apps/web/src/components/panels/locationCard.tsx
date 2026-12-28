"use client";

import CloseIcon from "@mui/icons-material/Close";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import IconButton from "@mui/material/IconButton";
import Paper from "@mui/material/Paper";
import { useTheme } from "@mui/material/styles";
import useMediaQuery from "@mui/material/useMediaQuery";
import { useTranslations } from "next-intl";
import { type MouseEvent, type ReactNode, useSyncExternalStore } from "react";
import { useOnlyOpenCard } from "@/hooks/useOnlyOpenCard";
import { ICON_SIZE, RADIUS } from "@/integration-api/runtime/theme";
import { MAP_FOOTER_OBSTRUCTION_ID, useMapFooterBox } from "@/lib/mapFooterCenter";
import { useMapObstructionExtent } from "@/lib/mapObstructions";
import { subscribeMobileFooterSurfaces, topMobileFooterSurface } from "@/lib/mobileFooterSurface";

/**
 * The floating card for a point on the map (a dropped pin, the location dot):
 * a heading with its own close button, then a row of actions. Shared so every
 * such card sits in the same place and reads the same way.
 */

const CARD_GAP = 8;

function sheetTop(): number | null {
  const surface = topMobileFooterSurface();
  return surface ? surface.bottom - surface.visibleHeight : null;
}

/**
 * Where the phone card rests: above an open sheet, or above the map footer —
 * never over the map credits, which have to stay readable.
 */
function usePhoneCardBottom(): string {
  const footer = useMapFooterBox();
  const top = useSyncExternalStore(subscribeMobileFooterSurfaces, sheetTop, () => null);
  if (top !== null)
    return `${Math.max(0, window.innerHeight - top) + (footer.docked ? 0 : footer.height) + CARD_GAP}px`;
  return `calc(var(--omx-map-footer-bottom, var(--omx-safe-bottom)) + ${footer.height + CARD_GAP}px)`;
}

export function LocationCard({
  ariaLabel,
  icon,
  heading,
  credits,
  onClose,
  actions,
}: {
  ariaLabel: string;
  icon: ReactNode;
  /** The title and what follows it (address, coordinates). */
  heading: ReactNode;
  credits?: ReactNode;
  onClose: () => void;
  /** {@link LocationCardAction}s, the first usually `primary`. */
  actions: ReactNode;
}) {
  const tc = useTranslations("common");
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down("sm"));
  const phoneCardBottom = usePhoneCardBottom();
  const panelWidth = useMapObstructionExtent("sidebar");
  const bottom = Math.max(24, useMapObstructionExtent(MAP_FOOTER_OBSTRUCTION_ID) + CARD_GAP);
  useOnlyOpenCard(onClose);
  return (
    <Paper
      elevation={3}
      role="region"
      aria-label={ariaLabel}
      sx={{
        position: "absolute",
        zIndex: 11,
        borderRadius: RADIUS.surface,
        overflow: "auto",
        ...(isMobile
          ? { left: CARD_GAP, right: CARD_GAP, bottom: phoneCardBottom }
          : {
              bottom,
              maxHeight: `calc(100% - ${bottom + CARD_GAP}px)`,
              // Centred on the part of the map beside an open panel.
              left: `calc(50% + ${panelWidth / 2}px)`,
              transform: "translateX(-50%)",
              width: `min(480px, calc(100% - ${panelWidth + 32}px))`,
            }),
      }}
    >
      <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1, px: 2, pt: 1.5 }}>
        <Box
          sx={{
            display: "flex",
            color: "text.secondary",
            mt: 0.25,
            "& svg": { fontSize: ICON_SIZE.header },
          }}
        >
          {icon}
        </Box>
        <Box sx={{ flex: 1, minWidth: 0 }}>{heading}</Box>
        <IconButton
          onClick={onClose}
          aria-label={tc("close")}
          sx={{ width: 44, height: 44, mr: -1.5, mt: -1 }}
        >
          <CloseIcon />
        </IconButton>
      </Box>
      {credits}
      <Box
        sx={{
          display: "flex",
          gap: 1,
          px: 2,
          pt: 1.5,
          pb: 1.5,
          // A phone scrolls the row under the thumb; wider screens have
          // the room to show every action at once.
          ...(isMobile
            ? {
                overflowX: "auto",
                scrollbarWidth: "none",
                "&::-webkit-scrollbar": { display: "none" },
              }
            : { flexWrap: "wrap" }),
        }}
      >
        {actions}
      </Box>
    </Paper>
  );
}

export function LocationCardAction({
  icon,
  label,
  onClick,
  primary,
  disabled,
  menuOpen,
}: {
  icon: ReactNode;
  label: string;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  primary?: boolean;
  disabled?: boolean;
  /** Set on a button that opens a menu: whether that menu is open. */
  menuOpen?: boolean;
}) {
  return (
    <Button
      variant={primary ? "contained" : "outlined"}
      startIcon={icon}
      onClick={onClick}
      disabled={disabled}
      {...(menuOpen !== undefined && {
        "aria-haspopup": "menu" as const,
        "aria-expanded": menuOpen,
      })}
      sx={{
        flexShrink: 0,
        whiteSpace: "nowrap",
      }}
    >
      {label}
    </Button>
  );
}
