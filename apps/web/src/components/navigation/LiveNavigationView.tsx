"use client";

import Button from "@mui/material/Button";
import Snackbar from "@mui/material/Snackbar";
import { useTranslations } from "next-intl";
import { useNavigationMutations } from "@/lib/navigation/trip/useNavigationMutations";
import { type OnDemandView, useOnDemandView } from "@/lib/onDemandView";

/**
 * Renders a live navigation screen, fetching its code first when needed.
 *
 * A new trip has already waited for it. A trip that was resumed, or that the
 * installed app started, may still have to fetch it, and the search and menu
 * are hidden by then. So a failed fetch says so and leaves a way to end the
 * trip.
 */
export function LiveNavigationView<Props extends object>({
  view,
  viewProps,
}: {
  view: OnDemandView<Props>;
  viewProps: Props;
}) {
  const { View, failed, retry } = useOnDemandView(view);
  if (View) return <View {...viewProps} />;
  return failed ? <NavigationLoadFailure onRetry={retry} /> : null;
}

function NavigationLoadFailure({ onRetry }: { onRetry: () => void }) {
  const t = useTranslations("navigation");
  const tCommon = useTranslations("common");
  const { endNavigation } = useNavigationMutations();
  return (
    <Snackbar
      open
      message={t("viewLoadFailed")}
      action={
        <>
          <Button size="small" color="inherit" onClick={onRetry}>
            {tCommon("retry")}
          </Button>
          <Button size="small" color="inherit" onClick={() => void endNavigation()}>
            {t("end")}
          </Button>
        </>
      }
    />
  );
}
