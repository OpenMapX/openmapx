"use client";

import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import TableCell from "@mui/material/TableCell";
import TableRow from "@mui/material/TableRow";
import Typography from "@mui/material/Typography";
import { repairConditions, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import type {
  ConditionsAdministration,
  ConditionsDecision,
  ConditionsStatus,
} from "@openmapx/core/api-contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { useAdminQueryState } from "@/lib/admin/useAdminQueryState";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { IDENTIFIER, InventoryTable } from "../shared/InventoryTable";
import { MetaRow } from "../shared/MetaRow";
import { useClientPagination } from "../shared/tableHooks";
import { useConditionsActions } from "./ConditionsActions";
import { inForce } from "./conditionsDecision";
import { FeedDataTable } from "./FeedData";
import {
  countBy,
  currencyOf,
  isHeld,
  needsAttention,
  standsStill,
  withoutProcess,
} from "./feedStanding";
import { HeldFeed } from "./HeldFeed";
import { RecoveryState, SetupExport } from "./RestoreState";
import { ServiceText } from "./ServiceText";
import { useWhen } from "./useWhen";

/** The optional second process. */
const HEAVY = "heavy";

type Problem = NonNullable<ConditionsStatus["feeds"][number]["problem"]>;

/** Why a process does not work for a feed, with the service's own words where they say more. */
function Problem({ problem: { code, message } }: { problem: Problem }) {
  const t = useTranslations("adminConditions");
  const text = t("problem", { code });
  return (
    <>
      <ServiceText text={text} message={message} />
      {text && code === "importer" && (
        <Box lang="en" sx={{ color: "text.secondary" }}>
          {message}
        </Box>
      )}
    </>
  );
}

/** What a newer service says and this page does not know. */
const OTHER = "other";
const ADOPTIONS = ["taken_up", "behind", "refused", "absent", "none", OTHER] as const;
const CURRENCIES = ["current", "expired", "never", "on_demand", "unknown"] as const;

/** The instance as it is decided, as each process took it up, and what stands still. */
export function StatusTab({
  status,
  administration,
}: {
  status: ConditionsStatus;
  administration: ConditionsAdministration;
}) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  const when = useWhen();
  const { act } = useConditionsActions();
  const { update } = useAdminQueryState();
  const { release, setup, trust, recovery, withdrawn, unreadable, feeds, roles, revision } = status;
  const { overdue = [] } = status;
  // What goes on by itself, or was decided here, comes after what waits for somebody.
  const standing = feeds
    .filter(standsStill)
    .sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)));
  const { paged, paginationProps } = useClientPagination(standing);
  const heavyFeeds = feeds.filter(
    (feed) => feed.role === "heavy" && feed.blocked !== "received",
  ).length;
  const heavyOff = administration.heavy.state !== "enabled";
  const working = feeds.filter((feed) => feed.running);
  /** Three things that say nothing of each other: taken up, at work right now, and current. */
  const adopted = countBy(
    feeds,
    ADOPTIONS,
    ({ adoption }) => ADOPTIONS.find((known) => known === adoption) ?? OTHER,
  )
    .map(([adoption, count]) => t("status.adoption", { adoption, count }))
    .join(", ");
  const currency = countBy(feeds, CURRENCIES, currencyOf)
    .map(([how, count]) => t("status.currency", { how, count }))
    .join(", ");

  const repaired = (decision: ConditionsDecision) =>
    t("repair.done", { revision: String(inForce(decision, t).revision ?? "") });
  const repair = (
    <Button
      size="small"
      onClick={() =>
        act({
          title: t("repair.title"),
          message: t("repair.message"),
          confirmLabel: t("repair.action"),
          run: async (admin, given) =>
            repaired(unwrapAdminResponse(await repairConditions(given, admin.write))),
          found: repaired,
        })
      }
    >
      {t("repair.action")}
    </Button>
  );
  const logs = `/admin/system/services/${encodeURIComponent(administration.serviceId)}?tab=logs`;
  return (
    <Stack sx={{ gap: 2 }}>
      {recovery && recovery.state !== "complete" && (
        <RecoveryState recovery={recovery} serviceId={administration.serviceId} />
      )}
      {(unreadable || !release) && (
        <Alert severity="error" action={repair}>
          <AlertTitle>{t(unreadable ? "status.unreadable" : "status.noRelease")}</AlertTitle>
          {unreadable && <span lang="en">{unreadable}</span>}
        </Alert>
      )}
      {withdrawn.map(({ digest, reason }) => (
        <Alert
          key={digest}
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={() => update({ tab: "importers" })}>
              {t("tab.importers")}
            </Button>
          }
        >
          <AlertTitle>{t("status.withdrawn", { digest: digest.slice(0, 12) })}</AlertTitle>
          <span lang="en">{reason}</span>
        </Alert>
      ))}
      {administration.remoteEndpoint && (
        <Alert severity="info">
          {t("status.mapReadsRemote", { endpoint: administration.remoteEndpoint })}
        </Alert>
      )}
      {overdue.length > 0 && (
        <Alert
          severity="warning"
          action={
            <Button color="inherit" size="small" component={Link} href={logs}>
              {t("status.logs")}
            </Button>
          }
        >
          <AlertTitle>{t("overdue.title")}</AlertTitle>
          <Box component="ul" sx={{ m: 0, pl: 2.5, listStyle: "disc" }}>
            {overdue.map(({ work, since }) => (
              <li key={work}>{t("overdue.work", { work, time: when(since) })}</li>
            ))}
          </Box>
          {t("overdue.note")}
        </Alert>
      )}
      {heavyOff && heavyFeeds > 0 && (
        <Alert severity="warning">{t("heavy.waiting", { count: heavyFeeds })}</Alert>
      )}

      <Paper component="section" variant="outlined" sx={{ p: 2 }} aria-label={t("status.instance")}>
        <Stack sx={{ gap: 0.75 }}>
          <MetaRow labelWidth={190} label={t("status.instance")} value={status.instance} />
          <MetaRow
            labelWidth={190}
            label={t("status.committed")}
            value={t("revision", { revision: String(revision) })}
          />
          <MetaRow
            labelWidth={190}
            label={t("status.release")}
            value={
              release &&
              t(release.pinned ? "release.namedPinned" : "release.named", {
                sequence: String(release.sequence),
                digest: release.digest.slice(0, 12),
                publisher: release.publisher ?? t("release.thisImage"),
              })
            }
          />
          <MetaRow
            labelWidth={190}
            label={t("status.taken")}
            value={adopted || t("waiting.noFeeds")}
          />
          <MetaRow
            labelWidth={190}
            label={t("status.working")}
            value={t("status.workingCount", {
              count: working.length,
              behind: working.filter(({ running }) => !running?.current).length,
            })}
          />
          <MetaRow labelWidth={190} label={t("status.data")} value={currency} />
          <MetaRow
            labelWidth={190}
            label={t("status.trust")}
            value={
              trust &&
              t(trust.current ? "status.trustUntil" : "status.trustExpired", {
                date: format.dateTime(trust.currentUntil),
              })
            }
          />
          <MetaRow
            labelWidth={190}
            label={t("status.setup")}
            value={
              setup
                ? t("status.setupSaved", {
                    date: format.dateTime(setup.exportedAt),
                    current: String(setup.current),
                  })
                : t("status.setupNever")
            }
          />
        </Stack>
        <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap", mt: 1.5 }}>
          <Button size="small" component={Link} href="/admin/data/coverage">
            {t("status.freshness")}
          </Button>
          <Button size="small" component={Link} href={logs}>
            {t("status.logs")}
          </Button>
          {repair}
        </Stack>
      </Paper>
      <SetupExport setup={setup} serviceId={administration.serviceId} />

      <AdminTableSurface title={t("processes.title")}>
        <InventoryTable
          label={t("processes.title")}
          columns={[
            t("processes.process"),
            t("processes.running"),
            t("processes.revision"),
            t("processes.problems"),
          ]}
        >
          {roles.map((role) => (
            <TableRow key={role.role} role="row">
              <TableCell role="cell">{t("role", { role: role.role })}</TableCell>
              <TableCell role="cell" data-label={t("processes.running")}>
                <Chip
                  size="small"
                  color={role.live ? "success" : "error"}
                  label={t(role.live ? "processes.live" : "processes.notLive")}
                />
              </TableCell>
              <TableCell role="cell" data-label={t("processes.revision")}>
                <span>
                  {t(role.current ? "processes.upToDate" : "processes.behind", {
                    adopted: String(role.adoptedRevision),
                    committed: String(revision),
                  })}
                </span>
              </TableCell>
              <TableCell role="cell" data-label={t("processes.problems")} align="right">
                <Box>
                  {role.halted && (
                    <Typography variant="body2" color="error" lang="en">
                      {role.halted}
                    </Typography>
                  )}
                  {Object.entries(role.problems).map(([what, problem]) => (
                    <div key={what}>
                      {`${what}: `}
                      <Problem problem={problem} />
                    </div>
                  ))}
                  {!role.halted && Object.keys(role.problems).length === 0 && t("none")}
                </Box>
              </TableCell>
            </TableRow>
          ))}
          {!roles.some((role) => role.role === HEAVY) && (
            <TableRow role="row">
              <TableCell role="cell">{t("role", { role: HEAVY })}</TableCell>
              <TableCell role="cell" colSpan={3}>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {t("heavy.state", { state: administration.heavy.state })}
                </Typography>
              </TableCell>
            </TableRow>
          )}
        </InventoryTable>
      </AdminTableSurface>

      <AdminTableSurface
        title={t("waiting.title")}
        description={
          standing.length === 0
            ? t(feeds.length === 0 ? "waiting.noFeeds" : "waiting.none")
            : undefined
        }
        pagination={<AdminTablePagination {...paginationProps} />}
      >
        {standing.length > 0 && (
          <InventoryTable
            label={t("waiting.title")}
            columns={[t("feed"), t("waiting.why"), t("waiting.next")]}
          >
            {paged.map((feed) => (
              <TableRow key={feed.id} role="row">
                <TableCell role="cell" sx={IDENTIFIER}>
                  {feed.id}
                </TableCell>
                <TableCell role="cell" data-label={t("waiting.why")}>
                  <Box>
                    {feed.blocked && <div>{t("state", { state: feed.blocked })}</div>}
                    {feed.unused && <div lang="en">{feed.unused}</div>}
                    {!feed.approved && !feed.blocked && (
                      <div>{t(feed.denied ? "waiting.denied" : "waiting.notApproved")}</div>
                    )}
                    {feed.waiting && (
                      <div>
                        {t("gap", {
                          reason: feed.waiting.reason,
                          names: feed.waiting.names.join(", "),
                        })}
                      </div>
                    )}
                    {feed.problem && (
                      <div>
                        <Problem problem={feed.problem} />
                      </div>
                    )}
                    {withoutProcess(feed) && !feed.problem && (
                      <div>{t("waiting.withoutProcess", { adoption: feed.adoption })}</div>
                    )}
                    {isHeld(feed) && <HeldFeed held={feed.data?.held} />}
                  </Box>
                </TableCell>
                <TableCell role="cell" data-label={t("waiting.next")} align="right">
                  <Button
                    size="small"
                    aria-label={t("waiting.openFeed", { feed: feed.id })}
                    onClick={() => update({ tab: "feeds", source: feed.id })}
                  >
                    {t("waiting.open")}
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </InventoryTable>
        )}
      </AdminTableSurface>

      <FeedDataTable feeds={feeds} />
    </Stack>
  );
}
