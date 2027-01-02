import type { ConditionsStatus } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { ServiceDetails } from "./ServiceDetails";

type Hold = NonNullable<ConditionsStatus["feeds"][number]["data"]>["held"];

/** Why the service keeps a feed's polls back, whether that passes by itself, and what helps. */
export function HeldFeed({ held, children }: { held: Hold; children?: ReactNode }) {
  const t = useTranslations("adminConditions");
  if (!held) return <div>{t("waiting.heldUnexplained")}</div>;
  const text = t("waiting.held", { reason: held.reason });
  return (
    <div>
      <div>{text || t("waiting.heldNewer")}</div>
      {children}
      {text ? <ServiceDetails message={held.message} /> : <div lang="en">{held.message}</div>}
    </div>
  );
}
