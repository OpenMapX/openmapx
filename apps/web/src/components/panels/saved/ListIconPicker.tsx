"use client";

import data from "@emoji-mart/data";
import de from "@emoji-mart/data/i18n/de.json";
import en from "@emoji-mart/data/i18n/en.json";
import Picker from "@emoji-mart/react";
import { useColorScheme } from "@mui/material/styles";
import { useLocale } from "next-intl";
import type { Locale } from "@/i18n/config";

// Handed over because the picker otherwise fetches its words from a public CDN.
const WORDS: Record<Locale, typeof en> = { de, en };

/** The emoji choice for a saved list's icon. Load it lazily: its emoji data is large. */
export function ListIconPicker({ onSelect }: { onSelect: (emoji: string) => void }) {
  const locale = useLocale() as Locale;
  const { mode, systemMode } = useColorScheme();
  return (
    <Picker
      data={data}
      i18n={WORDS[locale]}
      onEmojiSelect={(emoji: { native: string }) => onSelect(emoji.native)}
      theme={(mode === "system" ? systemMode : mode) === "dark" ? "dark" : "light"}
      previewPosition="none"
      skinTonePosition="search"
    />
  );
}
