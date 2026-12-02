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
 * use-intl returns a message given no values verbatim only when it holds no
 * argument, tag or escape (`getPlainMessage` in its `format-message`); any
 * other message needs values a label cannot supply, and formatting it would
 * log an error and render the key path.
 */
const NEEDS_FORMATTING = /[{<]|'[{}<#|']/;

type Translator = ReturnType<typeof useTranslations>;

/** The message at `key` when it renders as a plain label, else `null`. */
function plainLabel(t: Translator, key: string): string | null {
  if (!t.has(key)) return null;
  // `has` also accepts an object, a number or a name such as `constructor`
  // that resolves through the prototype; only a string is a label.
  const raw: unknown = t.raw(key);
  return typeof raw === "string" && !NEEDS_FORMATTING.test(raw) ? raw : null;
}

/**
 * Resolves a manifest `labelKey`: the integration's own message first, then
 * the host catalogue's (`<hostNamespace>.<key>`, or `<key>` at the root),
 * then the integration's name. A key that no catalogue holds as a plain label
 * never shows as its path and never reports an error.
 */
export function useIntegrationLabel(): IntegrationLabel {
  const t = useTranslations();
  return useCallback<IntegrationLabel>(
    (integration, key, hostNamespace) => {
      if (!key) return integration.name;
      return (
        plainLabel(t, `integrations.${integration.id}.${key}`) ??
        plainLabel(t, hostNamespace ? `${hostNamespace}.${key}` : key) ??
        integration.name
      );
    },
    [t],
  );
}
