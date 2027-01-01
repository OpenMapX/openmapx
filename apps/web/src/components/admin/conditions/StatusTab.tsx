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
import type { ConditionsAdministration, ConditionsStatus } from "@openmapx/core/api-contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { useAdminQueryState } from "@/lib/admin/useAdminQueryState";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { InventoryTable } from "../shared/InventoryTable";
import { MetaRow } from "../shared/MetaRow";
import { useClientPagination } from "../shared/tableHooks";
import { useConditionsActions } from "./ConditionsActions";
import { inForce } from "./conditionsDecision";
import { FeedDataTable } from "./FeedData";
import { noRoom, standsStill } from "./feedStanding";
import { ServiceText } from "./ServiceText";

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

/** How far a restored instance is, and what it cannot get back. */
function Recovery({ recovery }: { recovery: NonNullable<ConditionsStatus["recovery"]> }) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  return (
    <Alert severity={recovery.state === "complete" ? "success" : "warning"}>
      <AlertTitle>{t("recovery.state", { state: recovery.state })}</AlertTitle>
      {t("recovery.from", {
        exported: format.dateTime(recovery.exportedAt),
        revision: String(recovery.exportedRevision),
        restored: format.dateTime(recovery.restoredAt),
      })}
      {recovery.state === "held" && <Box sx={{ mt: 0.5 }}>{t("recovery.held")}</Box>}
      {recovery.products.length > 0 && (
        <Box component="ul" sx={{ m: 0, mt: 0.5, pl: 2.5, listStyle: "disc" }}>
          {recovery.products.map(({ product, state, current, rebuilding, waiting }) => (
            <li key={product}>
              <span lang="en">{product}</span>
              {": "}
              {t("recovery.product", {
                state,
                current: current.length,
                rebuilding: rebuilding.length,
                waiting: waiting.length,
              })}
            </li>
          ))}
        </Box>
      )}
      {recovery.lost.length > 0 && (
        <Box sx={{ mt: 0.5 }}>
          {t("recovery.lost")}
          <Box component="ul" sx={{ m: 0, pl: 2.5, listStyle: "disc" }}>
            {recovery.lost.map(({ what, until }) => (
              <li key={what}>
                <span lang="en">{what}</span>
                {until ? ` (${t("recovery.until", { date: format.dateTime(until) })})` : ""}
              </li>
            ))}
          </Box>
        </Box>
      )}
    </Alert>
  );
}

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
  const { act } = useConditionsActions();
  const { update } = useAdminQueryState();
  const { release, setup, trust, recovery, withdrawn, unreadable, feeds, roles, revision } = status;
  const standing = feeds.filter(standsStill);
  const { paged, paginationProps } = useClientPagination(standing);
  const heavyFeeds = feeds.filter((feed) => feed.role === "heavy").length;
  const heavyOff = administration.heavy.state !== "enabled";
  const polled = feeds.filter((feed) => feed.running).length;
  const behind = feeds.filter((feed) => feed.running && !feed.running.current).length;

  const repair = (
    <Button
      size="small"
      onClick={() =>
        act({
          title: t("repair.title"),
          message: t("repair.message"),
          confirmLabel: t("repair.action"),
          run: async (admin, reason) => {
            const decision = inForce(
              unwrapAdminResponse(await repairConditions({ reason }, admin.write)),
              t,
            );
            return t("repair.done", { revision: String(decision.revision ?? "") });
          },
        })
      }
    >
      {t("repair.action")}
    </Button>
  );
  return (
    <Stack sx={{ gap: 2 }}>
      {recovery && recovery.state !== "complete" && <Recovery recovery={recovery} />}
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
            label={t("status.polled")}
            value={t("status.polledCount", { running: polled, behind, total: feeds.length })}
          />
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
                ? t(setup.current ? "status.setupCurrent" : "status.setupOutdated", {
                    date: format.dateTime(setup.exportedAt),
                  })
                : t("status.setupNever")
            }
          />
        </Stack>
        <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap", mt: 1.5 }}>
          <Button size="small" component={Link} href="/admin/data/coverage">
            {t("status.freshness")}
          </Button>
          <Button
            size="small"
            component={Link}
            href={`/admin/system/services/${encodeURIComponent(administration.serviceId)}?tab=logs`}
          >
            {t("status.logs")}
          </Button>
          {repair}
        </Stack>
      </Paper>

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
        description={standing.length === 0 ? t("waiting.none") : undefined}
        pagination={<AdminTablePagination {...paginationProps} />}
      >
        {standing.length > 0 && (
          <InventoryTable
            label={t("waiting.title")}
            columns={[t("feed"), t("waiting.why"), t("waiting.next")]}
          >
            {paged.map((feed) => (
              <TableRow key={feed.id} role="row">
                <TableCell role="cell">{feed.id}</TableCell>
                <TableCell role="cell" data-label={t("waiting.why")}>
                  <Box>
                    {feed.blocked && <div>{t("state", { state: feed.blocked })}</div>}
                    {!feed.approved && !feed.blocked && <div>{t("waiting.notApproved")}</div>}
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
                    {noRoom(feed) && <div>{t("waiting.noRoom")}</div>}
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
