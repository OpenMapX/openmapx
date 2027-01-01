import type { ConditionsDecision, ConditionsPreview } from "@openmapx/core/api-contracts";
import type { useTranslations } from "next-intl";
import { AdminDisplayError } from "@/lib/admin/adminRequestError";

export type Blocker = ConditionsPreview["blockers"][number];

type Translate = ReturnType<typeof useTranslations<"adminConditions">>;

/** What the record of a decision says stood in its way. */
export const decisionBlockers = ({ result }: ConditionsDecision): Blocker[] =>
  result.blockers ?? [];

/** The same, a line each. The service words the particulars, and words them in English. */
export const decisionReasons = (decision: ConditionsDecision, t: Translate): string[] =>
  decisionBlockers(decision).map(
    ({ feed, code, message, remedy }) =>
      `${feed ? `${feed}: ` : ""}${t("blocker", { code })} ${[message, remedy].filter(Boolean).join(": ")}`,
  );

/** Passes on a decision that is in force. A refused one changed nothing, and says why. */
export function inForce(decision: ConditionsDecision, t: Translate): ConditionsDecision {
  if (decision.outcome !== "refused") return decision;
  throw new AdminDisplayError(
    [
      t("review.outcome", { outcome: decision.outcome, revision: "" }),
      ...decisionReasons(decision, t),
    ].join(" "),
  );
}
