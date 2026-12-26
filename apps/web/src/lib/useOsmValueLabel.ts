"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";

/** An OpenStreetMap value as text: "pay_per_use" → "Pay per use". */
export function readableOsmValue(value: string): string {
  return (value.charAt(0).toUpperCase() + value.slice(1)).replace(/_/g, " ");
}

/**
 * The reader-facing name of an OpenStreetMap value: `("cuisine", "coffee_shop")` →
 * "Coffee" / "Kaffee". `osmValues` holds the common values whose tag does not already
 * read well in every language; any other value is shown as text, through `fallback`.
 */
export function useOsmValueLabel(): (
  kind: string,
  value: string,
  fallback?: (value: string) => string,
) => string {
  const t = useTranslations("osmValues");
  return useCallback(
    (kind, value, fallback = readableOsmValue) => {
      const key = `${kind}.${value.toLowerCase().replace(/[:-]/g, "_")}`;
      return t.has(key) ? t(key) : fallback(value);
    },
    [t],
  );
}

/** The names of a `;`-separated value, each once: "noodle;noodles;soup" → ["Noodles", "Soups"]. */
export function osmListLabels(value: string, label: (value: string) => string): string[] {
  const values = value.split(";").map((part) => part.trim());
  return [...new Set(values.filter(Boolean).map(label))];
}
