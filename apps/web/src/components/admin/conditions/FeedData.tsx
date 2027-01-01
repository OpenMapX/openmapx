import Box from "@mui/material/Box";
import TableCell from "@mui/material/TableCell";
import TableRow from "@mui/material/TableRow";
import Typography from "@mui/material/Typography";
import type { ConditionsStatus } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { InventoryTable } from "../shared/InventoryTable";
import { useClientPagination } from "../shared/tableHooks";

type Feed = ConditionsStatus["feeds"][number];
type Data = Pick<Feed, "data" | "accessMode">;

/** A feed that is asked when a read needs it is as old as the last one, which is no fault. */
const onDemand = ({ accessMode }: Data) => accessMode === "on_demand";
const expired = (feed: Data) =>
  !onDemand(feed) && !!feed.data?.freshUntil && Date.parse(feed.data.freshUntil) <= Date.now();

/** Until when what a feed brought counts as current. */
function Currency({ feed }: { feed: Data }) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  if (onDemand(feed)) return <span>{t("data.onDemand")}</span>;
  const late = expired(feed);
  const until = feed.data?.freshUntil;
  return (
    <Box
      component="span"
      sx={late ? { color: "var(--mui-palette-Alert-warningColor)", fontWeight: 600 } : undefined}
    >
      {until
        ? t(late ? "data.expired" : "data.until", { date: format.dateTime(until) })
        : t("data.unknown")}
    </Box>
  );
}

/** The same of one feed, in the dialog about it. */
export function FeedDataSummary({ data, accessMode }: Data) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  const asked = accessMode === "on_demand";
  return (
    <Typography variant="body2" component="div">
      {asked && <div>{t("data.onDemandNote")}</div>}
      {!data && t(asked ? "data.neverRead" : "data.never")}
      {data && !asked && <Currency feed={{ data, accessMode }} />}
      {data?.confirmedAt && (
        <div>{`${t("data.confirmed")}: ${format.dateTime(data.confirmedAt)}`}</div>
      )}
      {data?.lastOutcome && (
        <div>{`${t("data.lastPoll")}: ${t("data.outcome", { outcome: data.lastOutcome })}`}</div>
      )}
    </Typography>
  );
}

/** What is out of date comes first, then what never came. Within each, the service's order stays. */
const rank = (feed: Feed) => (expired(feed) ? 0 : onDemand(feed) || feed.data?.freshUntil ? 2 : 1);

/** How current the data of every selected feed is. */
export function FeedDataTable({ feeds }: { feeds: readonly Feed[] }) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  const { paged, paginationProps } = useClientPagination(
    feeds.toSorted((a, b) => rank(a) - rank(b)),
  );
  if (feeds.length === 0) return null;
  return (
    <AdminTableSurface
      title={t("data.title")}
      description={t("data.about")}
      pagination={<AdminTablePagination {...paginationProps} />}
    >
      <InventoryTable
        label={t("data.title")}
        columns={[t("feed"), t("data.lastPoll"), t("data.confirmed"), t("data.current")]}
      >
        {paged.map(({ id, data, accessMode }) => (
          <TableRow key={id} role="row">
            <TableCell role="cell">{id}</TableCell>
            <TableCell role="cell" data-label={t("data.lastPoll")}>
              <span>
                {data?.lastOutcome
                  ? t("data.outcome", { outcome: data.lastOutcome })
                  : t(accessMode === "on_demand" ? "data.neverRead" : "data.never")}
              </span>
            </TableCell>
            <TableCell role="cell" data-label={t("data.confirmed")}>
              <span>{format.timestamp(data?.confirmedAt)}</span>
            </TableCell>
            <TableCell role="cell" data-label={t("data.current")} align="right">
              <Currency feed={{ data, accessMode }} />
            </TableCell>
          </TableRow>
        ))}
      </InventoryTable>
    </AdminTableSurface>
  );
}
