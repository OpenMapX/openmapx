"use client";

import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { useCallback } from "react";

export type IntegrationLabel = (
  integration: Pick<IntegrationMetadata, "id" | "name">,
  key: string | undefined,
  hostNamespace: string | null,
) => string;

/**
 * Resolves a manifest `labelKey`: the integration's own message first, then
 * the host catalogue's (`<hostNamespace>.<key>`, or `<key>` at the root),
 * then the integration's name. Every step asks `has` first, so a key no
 * catalogue knows never shows as its path and never reports a missing message.
 */
export function useIntegrationLabel(): IntegrationLabel {
  const t = useTranslations();
  return useCallback<IntegrationLabel>(
    (integration, key, hostNamespace) => {
      if (!key) return integration.name;
      const own = `integrations.${integration.id}.${key}`;
      if (t.has(own)) return t(own);
      const host = hostNamespace ? `${hostNamespace}.${key}` : key;
      if (t.has(host)) return t(host);
      return integration.name;
    },
    [t],
  );
}
