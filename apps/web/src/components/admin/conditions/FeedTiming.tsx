import Alert from "@mui/material/Alert";
import TableCell from "@mui/material/TableCell";
import TableRow from "@mui/material/TableRow";
import Typography from "@mui/material/Typography";
import type { ConditionsPreview } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { InventoryTable } from "../shared/InventoryTable";
import { Details } from "./ServiceDetails";
import { useAmounts } from "./useAmounts";
import { useWhen } from "./useWhen";

type FeedPreview = ConditionsPreview["feeds"][number];

/**
 * Whether a change leaves a gap in what is stored of a feed. Only a gap or a
 * wait stands out. Each instant is there for whoever opens the list.
 */
export function FeedTiming({
  feed: { state, interval, coverage = [], waits = [] },
}: {
  feed: Pick<FeedPreview, "state" | "interval" | "coverage" | "waits">;
}) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  const when = useWhen();
  const { interval: duration } = useAmounts();
  const polled = state === "approved";
  const gaps = coverage.filter(({ gapSec }) => gapSec);
  const last = waits.at(-1);
  const standing = !polled
    ? "still"
    : coverage.some(({ expired }) => expired)
      ? "expired"
      : "covered";
  return (
    <>
      {interval?.gapSec ? (
        <Alert severity="warning">{t("review.gap", { gap: duration(interval.gapSec) })}</Alert>
      ) : null}
      {gaps.map(({ part, until, requestFrom, gapSec = 0 }) => (
        <Alert key={part} severity="warning">
          {t("review.coverageGap", {
            part,
            gap: duration(gapSec),
            until: until ? format.relative(until) : t("unknown"),
            from: requestFrom ? format.relative(requestFrom) : t("unknown"),
          })}
        </Alert>
      ))}
      {last && (
        <Alert severity="info">
          {t("review.waits", { time: format.relative(last.requestFrom) })}
        </Alert>
      )}
      {coverage.length > 0 && gaps.length === 0 && (
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("review.timing", { standing })}
        </Typography>
      )}
      {coverage.length + waits.length > 0 && (
        <Details summary={t("review.times")}>
          {coverage.length > 0 && (
            <InventoryTable
              label={t("review.times")}
              columns={[
                t("review.what"),
                t("review.validUntil"),
                t("review.askedFrom"),
                t("endpoints.address"),
              ]}
            >
              {coverage.map(({ part, endpoint, until, expired, requestFrom }) => (
                <TableRow key={part} role="row">
                  <TableCell role="cell">{t("review.part", { part })}</TableCell>
                  <TableCell role="cell" data-label={t("review.validUntil")}>
                    <span>
                      {until
                        ? expired
                          ? t("review.lapsed", { time: when(until) })
                          : when(until)
                        : t("review.noDeadline")}
                    </span>
                  </TableCell>
                  <TableCell role="cell" data-label={t("review.askedFrom")}>
                    <span>
                      {requestFrom
                        ? when(requestFrom)
                        : t(polled ? "review.nextPoll" : "review.standsStill")}
                    </span>
                  </TableCell>
                  <TableCell role="cell" data-label={t("endpoints.address")} align="right">
                    <span>{endpoint}</span>
                  </TableCell>
                </TableRow>
              ))}
            </InventoryTable>
          )}
          {waits.map(({ endpoint, requestFrom }) => (
            <div key={endpoint}>{t("review.wait", { endpoint, time: when(requestFrom) })}</div>
          ))}
          {coverage.length > 0 && <div>{t("review.timingNote")}</div>}
        </Details>
      )}
    </>
  );
}
