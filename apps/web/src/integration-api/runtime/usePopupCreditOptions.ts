"use client";

import { useTranslations } from "next-intl";
import { useMemo } from "react";
import type { PopupCreditsOptions } from "@/integration-api/map/popupCredits";
import { useAttributionLabels } from "@/lib/attributionLabels";
import { useAttributionLogoAssets } from "@/lib/useAttributionLogoAssets";

/**
 * The viewer's wording for popup credits — the change notice, the credits
 * disclosure and source links — and the logos they resolve, as panel credit
 * strips use them. Keep the result in a ref for popups built in imperative
 * map handlers.
 */
export function usePopupCreditOptions(): PopupCreditsOptions {
  const t = useTranslations("footer");
  const labels = useAttributionLabels();
  const logoAssets = useAttributionLogoAssets();
  const detailsLabel = t("attributions");
  const sourceLinkLabel = t("sourceLink");
  const terms = t("terms");
  const termsOfUse = t("termsOfUse");
  const varies = t("licenceVariesByItem");
  const retrieved = t("retrieved");
  return useMemo(
    () => ({
      labels: { ...labels, terms, termsOfUse, varies, retrieved },
      detailsLabel,
      sourceLinkLabel,
      logoAssets,
      get dark() {
        return (
          typeof document !== "undefined" && document.documentElement.classList.contains("dark")
        );
      },
    }),
    [labels, detailsLabel, sourceLinkLabel, logoAssets, terms, termsOfUse, varies, retrieved],
  );
}
