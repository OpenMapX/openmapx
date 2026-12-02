"use client";

import { useTranslations } from "next-intl";
import { useIntegrationSlot } from "@/extension-runtime/slotContext";

/**
 * next-intl's translator for the calling integration's own messages
 * (`messages/<locale>.json`), which the host serves under `integrations.<id>`.
 * Plain `useTranslations()` resolves at the catalogue root, where they are not.
 */
export function useIntegrationTranslations(namespace?: string): ReturnType<typeof useTranslations> {
  const { integrationId } = useIntegrationSlot();
  const base = `integrations.${integrationId}`;
  return useTranslations(namespace ? `${base}.${namespace}` : base);
}
