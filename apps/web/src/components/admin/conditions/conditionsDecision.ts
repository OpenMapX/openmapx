import type { ConditionsDecision, ConditionsPreview } from "@openmapx/core/api-contracts";
import type { useTranslations } from "next-intl";
import { AdminDisplayError } from "@/lib/admin/adminRequestError";

export type Blocker = ConditionsPreview["blockers"][number];

/** What the record of a decision says stood in its way. */
export function decisionBlockers(decision: ConditionsDecision): Blocker[] {
  const { result } = decision;
  const blockers =
    result && typeof result === "object" && "blockers" in result ? result.blockers : [];
  return Array.isArray(blockers)
    ? blockers.filter(
        (entry): entry is Blocker =>
          typeof entry?.code === "string" &&
          typeof entry.message === "string" &&
          typeof entry.remedy === "string",
      )
    : [];
}

/** Passes on a decision that is in force. A refused one changed nothing, and says why. */
export function inForce(
  decision: ConditionsDecision,
  t: ReturnType<typeof useTranslations<"adminConditions">>,
): ConditionsDecision {
  if (decision.outcome !== "refused") return decision;
  const reasons = decisionBlockers(decision).map(
    ({ code, message, remedy }) => `${t("blocker", { code })} ${message}: ${remedy}`,
  );
  throw new AdminDisplayError(
    [t("review.outcome", { outcome: decision.outcome, revision: "" }), ...reasons].join(" "),
  );
}
