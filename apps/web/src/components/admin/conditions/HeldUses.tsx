import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import type { ConditionsFeed, ConditionsPreview } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useAdminFormat } from "@/lib/admin/adminFormat";

/** Show only the inventory bound to the review. Feed details are fetched separately on demand. */
export function HeldUses({
  held,
  impact,
  children,
}: {
  held: NonNullable<ConditionsFeed["held"]>;
  impact?: ConditionsPreview["feeds"][number]["retained"];
  children?: ReactNode;
}) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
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
      {held.since && <div>{t("review.heldSince", { date: format.dateTime(held.since) })}</div>}
      {children}
      {impact && (
        <>
          <div>{t("review.heldRecords", { ...impact.kept })}</div>
          {(["read", "share", "copy"] as const).map((use) => (
            <div key={use}>
              {t("review.eligible", {
                use,
                before: impact.before[use],
                after: impact.after[use],
              })}
            </div>
          ))}
          <div>{t("review.deliveryUnknown", { fused: impact.kept.fused })}</div>
        </>
      )}
    </Alert>
  );
}
