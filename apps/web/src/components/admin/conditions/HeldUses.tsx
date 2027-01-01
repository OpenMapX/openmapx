import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import type { ConditionsFeed } from "@openmapx/core/api-contracts";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useConditionsAdmin } from "@/lib/admin/conditionsAdmin";

/**
 * What the stored records of a feed are held back from, and what would be
 * shown again: as many records, and the copies peers took of them.
 */
export function HeldUses({
  feed,
  held,
  children,
}: {
  feed: string;
  held: NonNullable<ConditionsFeed["held"]>;
  children?: ReactNode;
}) {
  const t = useTranslations("adminConditions");
  const { queries } = useConditionsAdmin();
  const { data, isPending } = useQuery(queries.feed(feed));
  const kept = data?.kept;
  return (
    <Alert severity="warning">
      <AlertTitle>
        {t("review.held", {
          uses: [
            ...held.uses.map((use) => t("use", { use })),
            ...(held.shareAlike ? [t("review.withoutShareAlike")] : []),
          ].join(", "),
          reason: held.reason,
        })}
      </AlertTitle>
      {!isPending && (
        <div>
          {kept
            ? t("review.heldRecords", {
                features: kept.features,
                situations: kept.situations,
                offers: kept.offers,
                readings: kept.readings,
                rawFiles: kept.rawFiles,
              })
            : t("review.heldUncounted")}
        </div>
      )}
      {children}
      {children && kept && (kept.fused > 0 || kept.subscriptions > 0) && (
        <div>{t("review.wouldShow", { fused: kept.fused, subscriptions: kept.subscriptions })}</div>
      )}
    </Alert>
  );
}
