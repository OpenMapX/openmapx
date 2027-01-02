import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TableCell from "@mui/material/TableCell";
import TableRow from "@mui/material/TableRow";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import type { ConditionsCapacity } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { IDENTIFIER, InventoryTable } from "../shared/InventoryTable";
import { useClientPagination } from "../shared/tableHooks";
import { ServiceText } from "./ServiceText";
import { OverLimit, TrialState } from "./TrialState";
import { useAmounts } from "./useAmounts";

const TOTALS = [
  "requestsPerDay",
  "downloadPerDay",
  "databaseWritesPerDay",
  "deviceWritesPerDay",
  "storedBytes",
  "cpuMsPerDay",
  "peakMemoryBytes",
  "peerEgressPerDay",
] as const;
const MEASURES = [...TOTALS, "cpuMs", "bytesPerOutput", "recoveryBytes", "recoverySec"] as const;
/** The instance names no area to compare with. */
const NO_AREA = "none";
type Measure = (typeof MEASURES)[number];
type Feed = ConditionsCapacity["feeds"][number];
type Amount = Feed["ageSec"];

/** Words a range and never more than is known: an open end is "at least". */
function useRange() {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  const { interval, bytes } = useAmounts();
  return (amount: { low: number; high?: number }, unit: "count" | "bytes" | "seconds") => {
    const show = (value: number) =>
      unit === "bytes" ? bytes(value) : unit === "seconds" ? interval(value) : format.number(value);
    const { low, high } = amount;
    if (high === undefined)
      return low === 0 ? t("costs.unknown") : t("costs.atLeast", { low: show(low) });
    return low === high ? show(low) : t("costs.range", { low: show(low), high: show(high) });
  };
}
const unitOf = (measure: Measure) =>
  measure === "requestsPerDay" || measure === "cpuMsPerDay" || measure === "cpuMs"
    ? "count"
    : measure === "recoverySec"
      ? "seconds"
      : "bytes";

/** The service supplies the reasons in English, including feed IDs and estimates. */
export function CostReasons({ reasons }: { reasons: readonly string[] }) {
  return (
    <Stack component="ul" sx={{ m: 0, pl: 2.5, listStyle: "disc", overflowWrap: "anywhere" }}>
      {reasons.map((reason) => (
        <li key={reason} lang="en">
          {reason}
        </li>
      ))}
    </Stack>
  );
}

/** What a selection takes, all together and feed by feed, with what each figure rests on. */
export function ConditionsCosts({ capacity }: { capacity: ConditionsCapacity }) {
  const t = useTranslations("adminConditions");
  const { bytes, interval } = useAmounts();
  const range = useRange();
  const [measure, setMeasure] = useState<Measure>("databaseWritesPerDay");
  const ranked = useMemo(
    () =>
      capacity.feeds.toSorted(
        (a, b) => (b[measure].high ?? b[measure].low) - (a[measure].high ?? a[measure].low),
      ),
    [capacity.feeds, measure],
  );
  const { paged, paginationProps } = useClientPagination<Feed>(ranked);
  const space = capacity.headroom;
  const format = useAdminFormat();
  const acquisition = ({ what, coverage, area }: Feed["acquires"]) => {
    const places = coverage.join(", ") || "—";
    if (what === "cell") return t("costs.cell", { coverage: places });
    if (what === "source") return t("costs.acquires", { coverage: places, area: area ?? NO_AREA });
    return t("unknown");
  };
  const share = (value: number) => {
    // Only an exact boundary should appear as all or none.
    if (value > 0 && value < 0.01) return "<" + format.percent(0.01);
    if (value > 0.99 && value < 1) return ">" + format.percent(0.99);
    return format.percent(value);
  };
  const perFeed = (feed: Feed) => {
    const cost = feed[measure];
    const expected = cost.expected;
    if ((measure === "recoveryBytes" || measure === "recoverySec") && expected !== undefined)
      return t("costs.trialOnly", {
        amount: measure === "recoverySec" ? interval(expected) : bytes(expected),
      });
    return range(cost, unitOf(measure));
  };
  const basis = (amount: Amount) => t("costs.basis", { basis: amount.basis });
  const stopped = capacity.feeds.flatMap(({ id, overLimit }) =>
    overLimit ? [{ id, overLimit }] : [],
  );
  // Each of those stands above with its amounts.
  const warnings = capacity.warnings.filter(
    ({ code, feed }) => code !== "stopped" || !stopped.some(({ id }) => id === feed),
  );
  return (
    <Stack sx={{ gap: 1.5 }}>
      {stopped.map(({ id, overLimit }) => (
        <Alert key={id} severity="warning">
          <AlertTitle>{t("costs.stopped", { feed: id })}</AlertTitle>
          <OverLimit over={overLimit} />
        </Alert>
      ))}
      <InventoryTable
        label={t("costs.totals")}
        columns={[t("costs.measure"), t("costs.amount"), t("costs.restsOn")]}
      >
        {TOTALS.map((name) => {
          const total = capacity.totals[name];
          return (
            <TableRow key={name} role="row">
              <TableCell role="cell">{t("costs.name", { measure: name })}</TableCell>
              <TableCell role="cell" data-label={t("costs.amount")}>
                <span>{range(total, unitOf(name))}</span>
              </TableCell>
              <TableCell role="cell" data-label={t("costs.restsOn")} align="right">
                <span>
                  {(["measured", "declared", "unknown"] as const)
                    .filter((part) => total.parts[part])
                    .map((part) => t("costs.part", { basis: part, count: total.parts[part] ?? 0 }))
                    .join(", ") || t("costs.noFeeds")}
                </span>
              </TableCell>
            </TableRow>
          );
        })}
        <TableRow role="row">
          <TableCell role="cell">{t("costs.memory")}</TableCell>
          <TableCell role="cell" data-label={t("costs.amount")}>
            <span>
              {t("costs.upTo", {
                high: bytes(capacity.memory.reduce((sum, lane) => sum + lane.bytes, 0)),
              })}
            </span>
          </TableCell>
          <TableCell role="cell" data-label={t("costs.restsOn")} align="right">
            <span>{t("costs.memoryBasis")}</span>
          </TableCell>
        </TableRow>
      </InventoryTable>
      <Stack sx={{ gap: 0.5 }}>
        <Typography variant="subtitle2">{t("costs.space")}</Typography>
        <Typography variant="body2">
          {t("costs.spaceDetail", {
            requiredSpace: bytes(space.requiredBytes),
            database: bytes(capacity.databaseBytes),
            reserved: bytes(space.reservedBytes),
            stagingSpace: bytes(space.stageBytes),
            wal: bytes(space.walBytes),
            maintenance: bytes(space.maintenanceBytes),
            growth: bytes(space.growthBytes),
          })}
        </Typography>
        {space.rollupLagSec !== undefined && (
          <Typography variant="body2">
            {t("costs.lag", { lag: interval(space.rollupLagSec) })}
          </Typography>
        )}
      </Stack>
      {capacity.feeds.length > 0 && (
        <>
          <TextField
            select
            size="small"
            label={t("costs.perFeed")}
            value={measure}
            onChange={(event) => setMeasure(event.target.value as Measure)}
            sx={{ maxWidth: 360 }}
          >
            {MEASURES.map((name) => (
              <MenuItem key={name} value={name}>
                {t("costs.name", { measure: name })}
              </MenuItem>
            ))}
          </TextField>
          <InventoryTable
            label={t("costs.perFeed")}
            columns={[
              t("feed"),
              t("costs.name", { measure }),
              t("costs.age"),
              t("costs.area"),
              t("costs.restsOn"),
            ]}
          >
            {paged.map((feed) => (
              <TableRow key={feed.id} role="row">
                <TableCell role="cell">
                  <Box sx={IDENTIFIER}>{feed.id}</Box>
                  <TrialState feed={feed} />
                  {feed.large && (
                    <Typography component="div" variant="caption" sx={{ color: "text.secondary" }}>
                      {t("costs.large")}
                    </Typography>
                  )}
                </TableCell>
                <TableCell role="cell" data-label={t("costs.name", { measure })}>
                  <span>{perFeed(feed)}</span>
                </TableCell>
                <TableCell role="cell" data-label={t("costs.age")}>
                  <span>{range(feed.ageSec, "seconds")}</span>
                </TableCell>
                <TableCell role="cell" data-label={t("costs.area")}>
                  <span>{acquisition(feed.acquires)}</span>
                  {feed.acquires.area && (
                    <Typography component="div" variant="caption">
                      {feed.acquires.insideArea === undefined
                        ? t("costs.unknownShare")
                        : t("costs.localShare", { share: share(feed.acquires.insideArea) })}
                    </Typography>
                  )}
                </TableCell>
                <TableCell role="cell" data-label={t("costs.restsOn")} align="right">
                  <span>{basis(feed[measure])}</span>
                </TableCell>
              </TableRow>
            ))}
          </InventoryTable>
          <AdminTablePagination {...paginationProps} />
        </>
      )}
      {warnings.length > 0 && (
        <Stack component="ul" sx={{ m: 0, pl: 2.5, gap: 0.25, listStyle: "disc" }}>
          {warnings.map(({ code, limit = "", feed = "", message }) => (
            <Typography
              key={`${code}:${limit}:${feed}:${message}`}
              component="li"
              variant="body2"
              sx={{ display: "list-item" }}
            >
              <ServiceText
                text={t("costs.warning", {
                  code,
                  limit: t("costs.name", { measure: limit }),
                  feed,
                })}
                message={message}
              />
            </Typography>
          ))}
        </Stack>
      )}
    </Stack>
  );
}
