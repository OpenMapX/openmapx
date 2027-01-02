import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Link from "@mui/material/Link";
import TableCell from "@mui/material/TableCell";
import TableRow from "@mui/material/TableRow";
import type { ConditionsFeedEndpoints } from "@openmapx/core/api-contracts";
import { useTranslations } from "next-intl";
import { InventoryTable } from "../shared/InventoryTable";
import { needsSomebody, standsStill } from "./feedStanding";
import { Details } from "./ServiceDetails";
import { useWhen } from "./useWhen";

const REPORT = "https://github.com/OpenConditions/openconditions/issues";
/** What the service states in place of a licence for a source its collection does not list. */
const UNLISTED = "not in the source list";

const isPast = (value: string | undefined) => !!value && Date.parse(value) <= Date.now();

/** The addresses a feed is read from. If one of them fails, the others go on. */
export function FeedEndpoints({
  endpoints,
  feed,
}: {
  endpoints: ConditionsFeedEndpoints["endpoints"];
  /** How the feed stands. One that stands still asks nobody, whatever its interval allows. */
  feed: Parameters<typeof standsStill>[0] | undefined;
}) {
  const t = useTranslations("adminConditions");
  const when = useWhen();
  const still = feed !== undefined && standsStill(feed);
  /** The time counts only for a feed that goes on by itself. */
  const next = (at: string | undefined) => {
    if (still && (!at || isPast(at) || needsSomebody(feed))) return t("review.standsStill");
    if (!at) return t("review.notAsked");
    return isPast(at) ? t("review.nextPoll") : when(at);
  };
  const late = endpoints.filter(({ standsUntil }) => isPast(standsUntil)).length;
  const standing = late === 0 ? "none" : late === endpoints.length ? "all" : "some";
  return (
    <Details
      summary={t("endpoints.summary", {
        count: endpoints.length,
        late,
        standing,
      })}
    >
      <InventoryTable
        label={t("endpoints.label")}
        columns={[
          t("endpoints.address"),
          t("endpoints.accepted"),
          t("review.validUntil"),
          t("review.askedFrom"),
        ]}
      >
        {endpoints.map(({ endpoint, acceptedAt, standsUntil, nextRequestAt }) => (
          <TableRow key={endpoint} role="row">
            <TableCell role="cell" sx={{ minWidth: 96 }}>
              {endpoint}
            </TableCell>
            <TableCell role="cell" data-label={t("endpoints.accepted")}>
              <span>{acceptedAt ? when(acceptedAt) : t("endpoints.notAccepted")}</span>
            </TableCell>
            <TableCell role="cell" data-label={t("review.validUntil")}>
              <span>
                {standsUntil
                  ? isPast(standsUntil)
                    ? t("review.lapsed", { time: when(standsUntil) })
                    : when(standsUntil)
                  : t("endpoints.noDeadline")}
              </span>
            </TableCell>
            <TableCell role="cell" data-label={t("review.askedFrom")} align="right">
              <span>{next(nextRequestAt)}</span>
            </TableCell>
          </TableRow>
        ))}
      </InventoryTable>
    </Details>
  );
}

/** The publishers within a collected feed whose records nobody gets to see, and why. */
export function LeftOutSources({ sources }: { sources: ConditionsFeedEndpoints["leftOut"] }) {
  const t = useTranslations("adminConditions");
  return (
    <Alert severity="info">
      <AlertTitle>{t("endpoints.leftOut", { count: sources.length })}</AlertTitle>
      <div>
        {t("endpoints.leftOutWhy")}{" "}
        <Link href={REPORT} target="_blank" rel="noopener noreferrer" color="inherit">
          {t("endpoints.report")}
        </Link>
      </div>
      <Details summary={t("endpoints.leftOutList")}>
        <Box
          component="ul"
          tabIndex={0}
          aria-label={t("endpoints.leftOutList")}
          sx={{ m: 0, pl: 2.5, listStyle: "disc", maxHeight: 240, overflow: "auto" }}
        >
          {sources.map(({ source, license }) => (
            <Box component="li" key={source} sx={{ overflowWrap: "anywhere" }}>
              {`${source}: `}
              {license === undefined
                ? t("endpoints.noLicence")
                : license === UNLISTED
                  ? t("endpoints.unlisted")
                  : license}
            </Box>
          ))}
        </Box>
      </Details>
    </Alert>
  );
}
