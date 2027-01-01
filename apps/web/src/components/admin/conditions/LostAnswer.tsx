import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import { useTranslations } from "next-intl";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import type { LostAnswer } from "@/lib/admin/conditionsAdmin";

/**
 * Says that nobody knows yet what came of an attempt whose answer was lost,
 * and asks the service as often as it takes. Only when the service has no
 * record of it and no longer works on it may it be tried again.
 */
export function LostAnswerAlert({
  lost,
  recorded = true,
  title,
  pending,
  failed,
  onLookUp,
  onClose,
}: {
  lost: LostAnswer;
  /** Whether the service keeps a record of it at all. A check for updates leaves none. */
  recorded?: boolean;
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
  const over = state === "none";
  const heading = t("lost.title", { state, recorded: String(recorded) });
  return (
    <Alert severity={over ? "info" : "warning"} onClose={over ? onClose : undefined}>
      <AlertTitle>{title ? `${title}: ${heading}` : heading}</AlertTitle>
      <div>{t("lost.text", { state, recorded: String(recorded) })}</div>
      {decision && (
        <div>
          {t("review.outcome", {
            outcome: decision.outcome,
            revision: String(decision.revision ?? ""),
          })}
        </div>
      )}
      {failed && <div>{t("lost.failed")}</div>}
      {lookedUpAt && !failed && (
        <div>{t("lost.lookedUp", { time: format.preciseTime(lookedUpAt) })}</div>
      )}
      {!over && (
        <Box sx={{ mt: 1 }}>
          <Button
            color="inherit"
            size="small"
            variant="outlined"
            disabled={pending}
            onClick={onLookUp}
          >
            {t(state === "lost" ? "lost.lookUp" : "lost.lookAgain")}
          </Button>
        </Box>
      )}
    </Alert>
  );
}
