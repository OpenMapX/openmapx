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
type FeedData = Feed["data"];

const expired = (data: FeedData) => !!data?.freshUntil && Date.parse(data.freshUntil) <= Date.now();

/** Until when what a feed brought counts as current. */
function Currency({ data }: { data: NonNullable<FeedData> }) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  const late = expired(data);
  return (
    <Box
      component="span"
      sx={late ? { color: "var(--mui-palette-Alert-warningColor)", fontWeight: 600 } : undefined}
    >
      {data.freshUntil
        ? t(late ? "data.expired" : "data.until", { date: format.dateTime(data.freshUntil) })
        : t("data.unknown")}
    </Box>
  );
}

/** The same of one feed, in the dialog about it. */
export function FeedDataSummary({ data }: { data: FeedData }) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  if (!data) return <Typography variant="body2">{t("data.never")}</Typography>;
  return (
    <Typography variant="body2" component="div">
      <Currency data={data} />
      {data.confirmedAt && (
        <div>{`${t("data.confirmed")}: ${format.dateTime(data.confirmedAt)}`}</div>
      )}
      {data.lastOutcome && (
        <div>{`${t("data.lastPoll")}: ${t("data.outcome", { outcome: data.lastOutcome })}`}</div>
      )}
    </Typography>
  );
}

/** What is out of date comes first, then what never came. Within each, the service's order stays. */
const rank = ({ data }: Feed) => (expired(data) ? 0 : data?.freshUntil ? 2 : 1);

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
        {paged.map(({ id, data }) => (
          <TableRow key={id} role="row">
            <TableCell role="cell">{id}</TableCell>
            <TableCell role="cell" data-label={t("data.lastPoll")}>
              <span>
                {data?.lastOutcome
                  ? t("data.outcome", { outcome: data.lastOutcome })
                  : t("data.never")}
              </span>
            </TableCell>
            <TableCell role="cell" data-label={t("data.confirmed")}>
              <span>{format.timestamp(data?.confirmedAt)}</span>
            </TableCell>
            <TableCell role="cell" data-label={t("data.current")} align="right">
              {data ? <Currency data={data} /> : <span>{t("data.unknown")}</span>}
            </TableCell>
          </TableRow>
        ))}
      </InventoryTable>
    </AdminTableSurface>
  );
}
