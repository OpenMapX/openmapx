"use client";

import SecurityIcon from "@mui/icons-material/Security";
import Chip from "@mui/material/Chip";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import type { AdminExtensionSecurityRating } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { useStoredTranslation } from "@/lib/admin/useStoredTranslation";

function ratingColor(score: number): "success" | "warning" | "error" {
  if (score >= 6) return "success";
  if (score >= 4) return "warning";
  return "error";
}

function ratingLabels(
  rating: AdminExtensionSecurityRating,
  translate: ReturnType<typeof useStoredTranslation>,
) {
  return rating.factors.map((fallback, index) => {
    const factor = rating.factorDetails?.[index];
    if (!factor) return fallback;
    const label = translate(`adminExtensions.ratingLabels.${factor.code}`, factor.params);
    if (!label) return fallback;
    const delta = factor.delta > 0 ? `+${factor.delta}` : `−${Math.abs(factor.delta)}`;
    return `${label} (${delta})`;
  });
}

/** The rating; its factors also open from the keyboard and by a long press. */
export function SecurityChip({ rating }: { rating: AdminExtensionSecurityRating }) {
  const translate = useStoredTranslation();
  const t = useTranslations("adminExtensions");
  return (
    <Tooltip
      title={ratingLabels(rating, translate).join(" · ") || t("noSpecialPrivileges")}
      describeChild
    >
      <Chip
        size="small"
        icon={<SecurityIcon />}
        label={t("securityScore", { score: rating.score })}
        color={ratingColor(rating.score)}
        variant="outlined"
        tabIndex={0}
      />
    </Tooltip>
  );
}

/** The advisory's text and the versions it covers, as the platform words the bound. */
export function AdvisoryText({
  reason,
  maxVersion,
}: {
  reason: string;
  maxVersion: string | null;
}) {
  const t = useTranslations("adminExtensions");
  return (
    <>
      <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
        {t("securityAdvisory", { advisory: reason })}
      </Typography>
      <Typography variant="body2">
        {maxVersion === null ? t("advisoryBoundAll") : t("advisoryBoundVersion", { maxVersion })}
      </Typography>
    </>
  );
}
