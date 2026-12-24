"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import {
  cleanSignTexts,
  exitNumberLabel,
  type ManeuverSign,
  signHeadline,
  visibleToward,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { RADIUS } from "@/integration-api/runtime/theme";
import { RouteShield } from "./RouteShield";
import { signPalette } from "./signPalette";

interface Props {
  sign: ManeuverSign;
  /** ISO 3166-1 alpha-2 country of the route origin; null falls back to the EU palette. */
  country?: string | null;
  size?: "banner" | "compact";
  /** The banner's full instruction already includes every headline name. */
  hideHeadline?: boolean;
}

/**
 * One interchange-signage line: exit-number badge, route-ref shields, then
 * toward destinations (or the exit name when no toward list exists). One
 * line, no wrap, ellipsised from the right. Plain text throughout, so the
 * banner's live region reads it as "Exit 20, A 46, Neuss-Zentrum".
 */
export function ExitSignStrip({ sign, country, size = "banner", hideHeadline = false }: Props) {
  const t = useTranslations("navigation");
  const exitNumber = exitNumberLabel(sign.exitNumbers?.[0]);
  const shields = cleanSignTexts(sign.exitBranches ?? [], true).slice(0, 3);
  const headline = hideHeadline ? [] : visibleToward(signHeadline(sign));

  const palette = signPalette(country ?? null);
  if (!exitNumber && shields.length === 0 && headline.length === 0) return null;
  return (
    <Box
      // In the banner the distance heading above sits at line-height 1.1 while the
      // instruction below keeps body1's taller leading; the top margin evens the gaps.
      sx={{
        display: "flex",
        alignItems: "center",
        gap: 0.75,
        minWidth: 0,
        mt: size === "banner" ? 0.5 : 0,
      }}
      data-testid="exit-sign-strip"
    >
      {exitNumber && (
        <Box
          component="span"
          data-testid="exit-number-badge"
          sx={{
            bgcolor: palette.exitBadge.bg,
            color: palette.exitBadge.fg,
            borderRadius: RADIUS.field,
            px: 0.75,
            py: 0.25,
            fontWeight: 700,
            fontSize: size === "banner" ? 13 : 11,
            whiteSpace: "nowrap",
            flexShrink: 0,
          }}
        >
          {t("exitNumber", { number: exitNumber })}
        </Box>
      )}
      {shields.map((roadRef) => (
        <RouteShield key={roadRef} roadRef={roadRef} country={country} size={size} />
      ))}
      {headline.length > 0 && (
        <Typography
          component="span"
          variant={size === "banner" ? "body2" : "caption"}
          sx={{ whiteSpace: "nowrap", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}
        >
          {headline.join(" · ")}
        </Typography>
      )}
    </Box>
  );
}
