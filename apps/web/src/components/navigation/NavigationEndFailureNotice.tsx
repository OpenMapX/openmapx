"use client";

import { useTranslations } from "next-intl";
import { BottomNotice } from "@/components/ui/BottomNotice";
import { useTripEndFailure } from "@/lib/navigation/trip/tripEndFailure";

/**
 * Says that ending a trip failed: either its session refused and guidance is
 * still running, or it did not answer and the trip may not have ended.
 * Keyed by the failure, so each failure shows a fresh notice.
 */
export function NavigationEndFailureNotice() {
  const t = useTranslations("navigation");
  const failure = useTripEndFailure((state) => state.failure);
  const dismiss = useTripEndFailure((state) => state.dismiss);
  return (
    <BottomNotice
      key={failure?.id ?? 0}
      open={failure !== null}
      message={failure?.kind === "unconfirmed" ? t("endUnconfirmed") : t("endFailed")}
      autoHideDuration={6000}
      onClose={(_event, reason) => {
        if (reason !== "clickaway") dismiss();
      }}
    />
  );
}
