"use client";

import Chip from "@mui/material/Chip";
import Link from "@mui/material/Link";
import { useTranslations } from "next-intl";

/**
 * Whether an extension setting manages a value: the resolved source says so,
 * or its ownership does. Shared values have one editor for all targets.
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
    <Link href="/admin/extensions?tab=installed" variant={variant} sx={{ display: "block" }}>
      {t("managedByExtensionSetting")}
    </Link>
  );
}
