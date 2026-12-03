"use client";

import Chip from "@mui/material/Chip";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";

/**
 * Whether an extension setting manages a value: the resolved source says so,
 * or its ownership does. Such a value is set by the extension's settings when
 * it is installed or updated, never in the component's form and never on the
 * host.
 */
export function isExtensionManaged(
  source: string | undefined,
  ownership?: { source?: string } | null,
): boolean {
  return source === "extension" || ownership?.source === "extension";
}

export function ExtensionManagedChip() {
  const t = useTranslations("adminShared");
  return (
    <Chip
      label={t("extensionSettingChip")}
      size="small"
      color="secondary"
      sx={{ fontSize: "0.7rem" }}
    />
  );
}

export function ExtensionManagedNote({ variant = "caption" }: { variant?: "caption" | "body2" }) {
  const t = useTranslations("adminShared");
  return (
    <Typography variant={variant} sx={{ display: "block", color: "text.secondary" }}>
      {t("managedByExtensionSetting")}
    </Typography>
  );
}
