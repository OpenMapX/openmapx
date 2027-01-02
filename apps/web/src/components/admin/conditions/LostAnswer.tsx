import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import { useTranslations } from "next-intl";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import type { LostAnswer } from "@/lib/admin/conditionsAdmin";

/** No visible decision can also mean the original request is still in transit. */
export function LostAnswerAlert({
  lost,
  title,
  pending,
  failed,
  onLookUp,
  onClose,
}: {
  lost: LostAnswer;
  /** What was attempted, where that is not what the alert stands beside. */
  title?: string;
  pending: boolean;
  /** Whether the last look found nobody to ask. */
  failed: boolean;
  onLookUp: () => void;
  onClose?: () => void;
}) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  const { state, decision, lookedUpAt } = lost;
  const heading = t("lost.title", { state });
  return (
    <Alert severity="warning">
      <AlertTitle>{title ? `${title}: ${heading}` : heading}</AlertTitle>
      <div>{t("lost.text", { state })}</div>
      {decision && (
        <div>
          {t("review.outcome", {
            outcome: decision.outcome,
            revision: String(decision.revision ?? ""),
          })}
        </div>
      )}
      {state === "running" && decision?.outcome === "restricted" && decision.preview && (
        <Box sx={{ overflowWrap: "anywhere", mt: 1 }}>
          <div>{t("lost.interrupt")}</div>
          <code>
            {decision.baseRevision}.{decision.preview}
          </code>
        </Box>
      )}
      {failed && <div>{t("lost.failed")}</div>}
      {lookedUpAt && !failed && (
        <div>{t("lost.lookedUp", { time: format.preciseTime(lookedUpAt) })}</div>
      )}
      <Box sx={{ mt: 1 }}>
        <Button
          color="inherit"
          size="small"
          variant="outlined"
          disabled={pending}
          autoFocus={!title && state === "lost"}
          onClick={onLookUp}
        >
          {t(state === "lost" ? "lost.lookUp" : "lost.lookAgain")}
        </Button>
        {(state === "none" || state === "claimed") && onClose && (
          <Button color="inherit" size="small" disabled={pending} onClick={onClose}>
            {t("lost.checked", { state })}
          </Button>
        )}
      </Box>
    </Alert>
  );
}
