import type { CoverageRegion } from "@openmapx/core/coverage";
import { useTranslations } from "next-intl";

/** A region's own name, or the reader's words for sources that name no region. */
export function useRegionLabel(): (region: CoverageRegion) => string {
  const t = useTranslations("adminCoverage");
  return (region) => (region.kind === "unassigned" ? t("sources.regionUnknown") : region.label);
}
