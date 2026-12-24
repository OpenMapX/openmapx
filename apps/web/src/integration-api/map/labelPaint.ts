"use client";

import { useColorScheme } from "@mui/material/styles";
import type { SymbolLayerSpecification } from "maplibre-gl";

/** Whether the map shows the dark basemap, which follows the app's colour scheme. */
export function useDarkMap(): boolean {
  const { mode, systemMode } = useColorScheme();
  return (mode === "system" ? systemMode : mode) === "dark";
}

const LABEL_COLOURS = {
  neutral: { light: "#333333", dark: "#E8EAED" },
  /** Search results and saved places, in the hue of their markers. */
  result: { light: "#B3261E", dark: "#F2B8B5" },
  /** Things the user draws or follows: a flight, a measurement. */
  route: { light: "#1A73E8", dark: "#8AB4F8" },
  platform: { light: "#14532D", dark: "#86EFAC" },
} as const;

/**
 * Text colour and halo of an overlay's own labels. The halo has the tone of the
 * basemap under it: a white one on the dark map glows and swallows the letters.
 */
export function labelPaint(
  dark: boolean,
  colour: keyof typeof LABEL_COLOURS = "neutral",
): NonNullable<SymbolLayerSpecification["paint"]> {
  return {
    "text-color": LABEL_COLOURS[colour][dark ? "dark" : "light"],
    "text-halo-color": dark ? "rgba(11, 15, 20, 0.85)" : "#FFFFFF",
    "text-halo-width": 1.5,
  };
}
