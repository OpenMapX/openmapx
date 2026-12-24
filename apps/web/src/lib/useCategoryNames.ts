import type { IntegrationMetadata } from "@openmapx/core/api-contracts";
import { useLocale, useTranslations } from "next-intl";
import { useCallback } from "react";

/** The name of a built-in category in the app's language; any other id stays as it is. */
export function useCategoryName(): (id: string) => string {
  const t = useTranslations("category.names");
  return useCallback((id) => (t.has(id) ? t(id) : id), [t]);
}

/**
 * The name of the category an integration adds to search: `searchCategory` of
 * its strings in the app's language, else the label of its manifest.
 */
export function useSearchCategoryName(): (integration: IntegrationMetadata) => string {
  const locale = useLocale();
  return useCallback(
    ({ id, frontend, strings }) => {
      const translated = strings?.[locale]?.searchCategory;
      if (typeof translated === "string") return translated;
      return frontend?.searchCategory?.label ?? frontend?.searchCategory?.id ?? id;
    },
    [locale],
  );
}
