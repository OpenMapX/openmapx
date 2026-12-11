"use client";

import { isSystemSavedList } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useCallback } from "react";

/**
 * A list's name as people read it: the lists every account starts with are
 * stored under a fixed key ("$favorites") and shown in the reader's language.
 */
export function useSavedListName(): (name: string) => string {
  const t = useTranslations("saved");
  return useCallback((name: string) => (isSystemSavedList(name) ? t(name.slice(1)) : name), [t]);
}
