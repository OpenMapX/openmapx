import Typography from "@mui/material/Typography";
import type { ConditionsCapacity } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { useAmounts } from "./useAmounts";
import { useWhen } from "./useWhen";

type Feed = Pick<
  ConditionsCapacity["feeds"][number],
  "id" | "qualification" | "retry" | "overLimit"
>;

/** Which limit a measured feed does not fit, by how much, and what helps. */
export function OverLimit({ over }: { over: NonNullable<Feed["overLimit"]> }) {
  const t = useTranslations("adminConditions");
  const { bytes, interval } = useAmounts();
  const { limit, allowed, needs, own } = over;
  const name = t("costs.name", { measure: limit });
  if (needs === undefined)
    return <div>{t("costs.overUnchecked", { code: limit, limit: name })}</div>;
  const amount = (value: number) =>
    limit === "cpuMsPerDay" ? interval(value / 1000) : bytes(value);
  return (
    <>
      <div>
        {t("costs.over", {
          limit: name,
          needs: amount(needs),
          allowed: amount(allowed),
          excess: amount(Math.max(0, needs - allowed)),
        })}
        {own !== undefined && ` ${t("costs.overOwn", { own: amount(own) })}`}
      </div>
      <div>{t("costs.overRemedy", { limit })}</div>
    </>
  );
}

/** When a trial without a result is repeated. */
export function NextTrial({ retry }: { retry: Feed["retry"] }) {
  const t = useTranslations("adminConditions");
  const when = useWhen();
  if (!retry?.after) return null;
  return (
    <div>
      {t("waiting.nextTrial", { time: when(retry.after) })}
      {retry.failures > 1 && ` ${t("costs.retryCount", { count: retry.failures })}`}
    </div>
  );
}

/** How far the measurement of a large feed is, and when it goes on. */
export function TrialState({ feed: { qualification, retry } }: { feed: Feed }) {
  const t = useTranslations("adminConditions");
  const when = useWhen();
  if (!qualification) return null;
  return (
    <Typography component="div" variant="caption" sx={{ maxWidth: "36ch" }}>
      <div>{t("costs.trial", { status: qualification })}</div>
      {qualification === "failed" && (
        <div>
          {retry?.after ? t("costs.retryAt", { time: when(retry.after) }) : t("costs.retryNext")}
          {retry && retry.failures > 1 && ` ${t("costs.retryCount", { count: retry.failures })}`}
        </div>
      )}
    </Typography>
  );
}
