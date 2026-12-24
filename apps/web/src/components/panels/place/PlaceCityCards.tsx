"use client";

import Box from "@mui/material/Box";
import ButtonBase from "@mui/material/ButtonBase";
import Typography from "@mui/material/Typography";
import type { ReactNode } from "react";
import { BRAND, RADIUS } from "@/integration-api/runtime/theme";
import { PanelSectionTitle } from "../shared/PanelSectionTitle";

const CARD_WIDTH = 168;
const CARD_IMAGE_HEIGHT = 112;

/**
 * A titled section containing a horizontally-scrolling row of {@link CityCard}s,
 * with an optional centred "view more" action below. Used by the city place
 * panel for Hotels and Neighborhoods.
 */
export function CityCardRow({
  title,
  action,
  children,
}: {
  title: string;
  action?: { label: string; onClick: () => void };
  children: ReactNode;
}) {
  return (
    <Box sx={{ mt: 2 }}>
      <PanelSectionTitle>{title}</PanelSectionTitle>
      <Box
        sx={{
          display: "flex",
          gap: 1.5,
          overflowX: "auto",
          // Let cards bleed to the panel edges and scroll past them.
          mx: -2,
          px: 2,
          pb: 0.5,
          scrollbarWidth: "none",
          "&::-webkit-scrollbar": { display: "none" },
        }}
      >
        {children}
      </Box>
      {action && (
        <Box sx={{ display: "flex", justifyContent: "center", mt: 1.5 }}>
          <ButtonBase
            onClick={action.onClick}
            sx={{
              color: BRAND,
              typography: "body2",
              fontWeight: 500,
              py: 0.5,
              px: 1,
              borderRadius: RADIUS.field,
            }}
          >
            {action.label}
          </ButtonBase>
        </Box>
      )}
    </Box>
  );
}

/**
 * A single fixed-width card: image (or icon placeholder) on top, a bold name and
 * an optional secondary subtitle below. The whole card is clickable.
 */
export function CityCard({
  imageUrl,
  imageAttribution,
  name,
  subtitle,
  placeholder,
  onClick,
}: {
  imageUrl?: string;
  imageAttribution?: ReactNode;
  name: string;
  subtitle?: ReactNode;
  /** Shown centred in the image area when no `imageUrl` is available. */
  placeholder?: ReactNode;
  onClick: () => void;
}) {
  return (
    <Box sx={{ width: CARD_WIDTH, flexShrink: 0 }}>
      <ButtonBase
        onClick={onClick}
        sx={{
          width: CARD_WIDTH,
          flexShrink: 0,
          display: "block",
          textAlign: "left",
          borderRadius: RADIUS.card,
          overflow: "hidden",
          border: "1px solid var(--omx-border-light)",
          bgcolor: "background.paper",
          "&:hover": { boxShadow: 2 },
        }}
      >
        <Box
          sx={{
            height: CARD_IMAGE_HEIGHT,
            bgcolor: "action.hover",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: "text.disabled",
          }}
        >
          {imageUrl ? (
            <Box
              component="img"
              src={imageUrl}
              alt={name}
              loading="lazy"
              sx={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
            />
          ) : (
            placeholder
          )}
        </Box>
        <Box sx={{ p: 1 }}>
          <Typography
            variant="body2"
            sx={{
              fontWeight: 600,
              color: "text.primary",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {name}
          </Typography>
          {subtitle && (
            <Typography
              variant="caption"
              component="div"
              sx={{
                color: "text.secondary",
                mt: 0.25,
                display: "-webkit-box",
                WebkitLineClamp: 2,
                WebkitBoxOrient: "vertical",
                overflow: "hidden",
              }}
            >
              {subtitle}
            </Typography>
          )}
        </Box>
      </ButtonBase>
      {imageUrl && imageAttribution && (
        <Box
          component="span"
          sx={{ display: "block", px: 1, typography: "caption", textAlign: "left" }}
        >
          {imageAttribution}
        </Box>
      )}
    </Box>
  );
}
