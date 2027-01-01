"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { revokeConditionsCredentials, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import type { ConditionsAccountStanding, ConditionsFeed } from "@openmapx/core/api-contracts";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { useConditionsAdmin, useConditionsError } from "@/lib/admin/conditionsAdmin";
import {
  AdminCatalogIdentity,
  AdminCatalogRow,
  AdminCatalogTable,
} from "../shared/AdminCatalogTable";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { CatalogFilters } from "../shared/CatalogFilters";
import { ErrorState } from "../shared/ErrorState";
import { TableEmptyState } from "../shared/TableEmptyState";
import { useClientPagination } from "../shared/tableHooks";
import { useConditionsActions } from "./ConditionsActions";
import { CredentialsDialog } from "./CredentialsDialog";
import { inForce } from "./conditionsDecision";
import { LoginDialog } from "./LoginDialog";

type Standing = "needed" | "waiting" | "held" | "empty";
const STANDINGS: readonly Standing[] = ["needed", "waiting", "held", "empty"];
const noAccounts: ConditionsAccountStanding[] = [];
const noFeeds: ConditionsFeed[] = [];
const holds = (account: ConditionsAccountStanding) =>
  account.authority !== "none" || account.login?.state === "valid";

/** The provider accounts the installed feeds go by. It says whether a value is held, never which. */
export function AccountsTab() {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  const errorText = useConditionsError();
  const { queries } = useConditionsAdmin();
  const { act } = useConditionsActions();
  const query = useQuery(queries.accounts());
  const feeds = useQuery(queries.feeds()).data ?? noFeeds;
  const [search, setSearch] = useState("");
  const [standing, setStanding] = useState<Standing | "all">("all");
  const [entering, setEntering] = useState<ConditionsAccountStanding | null>(null);
  const [loggingIn, setLoggingIn] = useState<ConditionsAccountStanding | null>(null);
  const selected = useMemo(
    () => new Set(feeds.filter((feed) => feed.selected).map((feed) => feed.id)),
    [feeds],
  );
  const accounts = query.data ?? noAccounts;
  const filtered = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return accounts.filter((account) => {
      const text = [account.account, ...account.fields.map(({ title }) => title), ...account.feeds]
        .join(" ")
        .toLowerCase();
      const fits = {
        all: true,
        needed: account.feeds.some((id) => selected.has(id)),
        waiting: account.waiting.length > 0,
        held: holds(account),
        empty: !holds(account),
      }[standing];
      return fits && words.every((word) => text.includes(word));
    });
  }, [accounts, search, standing, selected]);
  const { paged, paginationProps } = useClientPagination(filtered);
  return (
    <Stack sx={{ gap: 2 }}>
      <Paper
        component="section"
        variant="outlined"
        sx={{ p: 1.5 }}
        aria-label={t("accounts.filters")}
      >
        <CatalogFilters
          label={t("accounts.search")}
          placeholder={t("accounts.searchHint")}
          value={search}
          onChange={setSearch}
          onClear={() => {
            setSearch("");
            setStanding("all");
          }}
          filtered={!!search || standing !== "all"}
          applied={[standing === "all" ? "" : t("accounts.filter", { standing })]}
        >
          <TextField
            select
            size="small"
            label={t("feeds.standing")}
            value={standing}
            onChange={(event) => setStanding(event.target.value as typeof standing)}
          >
            <MenuItem value="all">{t("feeds.all")}</MenuItem>
            {STANDINGS.map((name) => (
              <MenuItem key={name} value={name}>
                {t("accounts.filter", { standing: name })}
              </MenuItem>
            ))}
          </TextField>
        </CatalogFilters>
      </Paper>
      {query.isError && (
        <ErrorState message={errorText(query.error)} onRetry={() => void query.refetch()} />
      )}
      <AdminTableSurface
        title={t("accounts.title")}
        description={
          <span role="status">
            {t("accounts.count", { shown: filtered.length, total: accounts.length })}
          </span>
        }
        pagination={<AdminTablePagination {...paginationProps} />}
      >
        <AdminCatalogTable
          label={t("accounts.title")}
          loading={query.isPending}
          columns={{
            name: t("account"),
            status: t("feeds.standing"),
            details: t("accounts.feeds"),
            trailing: t("accounts.actions"),
          }}
        >
          {query.data && paged.length === 0 && (
            <TableEmptyState colSpan={4} message={t("accounts.none")} />
          )}
          {paged.map((account) => (
            <AdminCatalogRow
              key={account.account}
              name={
                <AdminCatalogIdentity
                  id={account.fields.map(({ title }) => title).join(", ") || t("accounts.byLogin")}
                >
                  {account.account}
                </AdminCatalogIdentity>
              }
              status={
                <Stack sx={{ gap: 0.5, alignItems: "flex-start" }}>
                  {(account.fields.length > 0 || !account.login) && (
                    <Chip
                      size="small"
                      color={
                        account.authority === "both"
                          ? "error"
                          : account.authority === "none"
                            ? "default"
                            : "success"
                      }
                      variant={account.authority === "none" ? "outlined" : "filled"}
                      label={t("accounts.authority", { authority: account.authority })}
                    />
                  )}
                  {account.login && (
                    <Chip
                      size="small"
                      color={
                        account.login.state === "valid"
                          ? "success"
                          : account.login.state === "refused"
                            ? "error"
                            : "default"
                      }
                      variant={account.login.state === "none" ? "outlined" : "filled"}
                      label={t("login.state", { state: account.login.state })}
                    />
                  )}
                  {account.updatedAt && (
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>
                      {t("accounts.entered", { date: format.dateTime(account.updatedAt) })}
                    </Typography>
                  )}
                </Stack>
              }
              details={
                <Box>
                  <Typography variant="body2">
                    {t("accounts.feedCount", {
                      count: account.feeds.length,
                      selected: account.feeds.filter((id) => selected.has(id)).length,
                    })}
                  </Typography>
                  {account.waiting.length > 0 && (
                    <Typography variant="caption" sx={{ color: "warning.main" }}>
                      {t("accounts.waiting", {
                        feeds: account.waiting.map(({ id }) => id).join(", "),
                      })}
                    </Typography>
                  )}
                </Box>
              }
              trailing={
                <Stack direction="row" sx={{ gap: 0.5, justifyContent: "flex-end" }}>
                  {account.fields.length > 0 && (
                    <Button
                      size="small"
                      aria-label={t("accounts.enterFor", { account: account.account })}
                      onClick={() => setEntering(account)}
                    >
                      {t(holds(account) ? "accounts.replace" : "accounts.enter")}
                    </Button>
                  )}
                  {account.login && (
                    <Button
                      size="small"
                      aria-label={t("login.for", { account: account.account })}
                      onClick={() => setLoggingIn(account)}
                    >
                      {t("login.action")}
                    </Button>
                  )}
                  {holds(account) && (
                    <Button
                      size="small"
                      color="error"
                      aria-label={t("accounts.revokeFor", { account: account.account })}
                      onClick={() =>
                        act({
                          title: t("accounts.revokeFor", { account: account.account }),
                          message: t("accounts.revokeNote", {
                            count: account.feeds.filter((id) => selected.has(id)).length,
                          }),
                          confirmLabel: t("accounts.revoke"),
                          risky: true,
                          run: async (admin, reason) => {
                            inForce(
                              unwrapAdminResponse(
                                await revokeConditionsCredentials(
                                  account.account,
                                  { reason },
                                  admin.write,
                                ),
                              ),
                              t,
                            );
                            return t("accounts.revoked", { account: account.account });
                          },
                        })
                      }
                    >
                      {t("accounts.revoke")}
                    </Button>
                  )}
                </Stack>
              }
            />
          ))}
        </AdminCatalogTable>
      </AdminTableSurface>
      <Alert severity="info">{t("accounts.about")}</Alert>
      {entering && <CredentialsDialog account={entering} onClose={() => setEntering(null)} />}
      {loggingIn && <LoginDialog account={loggingIn} onClose={() => setLoggingIn(null)} />}
    </Stack>
  );
}
