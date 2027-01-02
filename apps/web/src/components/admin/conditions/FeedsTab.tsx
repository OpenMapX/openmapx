"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import Link from "@mui/material/Link";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import {
  denyConditionsFeeds,
  pauseConditionsFeeds,
  resumeConditionsFeeds,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import type {
  ConditionsAdministration,
  ConditionsChange,
  ConditionsDecision,
  ConditionsFeed,
} from "@openmapx/core/api-contracts";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { useConditionsAdmin, useConditionsError } from "@/lib/admin/conditionsAdmin";
import { useAdminQueryState } from "@/lib/admin/useAdminQueryState";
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
import { inForce } from "./conditionsDecision";
import { FeedDialog } from "./FeedDialog";
import { FeedStateChip } from "./FeedStateChip";
import { useAmounts } from "./useAmounts";

/** Filters a person looks for, from what needs them to what never will. */
const STANDS = ["attention", "approved", "stopped", "not_selected", "unavailable"] as const;
type Stand = (typeof STANDS)[number];

const needsAttention = (feed: ConditionsFeed) =>
  feed.selected &&
  (["review_required", "withdrawn", "recovering", "unavailable"].includes(feed.state) ||
    feed.credentials !== undefined ||
    feed.held !== undefined);
function stands(feed: ConditionsFeed, stand: Stand): boolean {
  switch (stand) {
    case "attention":
      return needsAttention(feed);
    case "approved":
      return feed.state === "approved";
    case "stopped":
      return ["paused", "withdrawn", "recovering", "unused", "received"].includes(feed.state);
    case "not_selected":
      return feed.state === "not_selected";
    case "unavailable":
      return ["disabled", "unavailable", "unknown"].includes(feed.state);
  }
}

/** What needs a decision comes first, then what is selected. Within each, the service's order stays. */
const rank = (feed: ConditionsFeed) => (needsAttention(feed) ? 0 : feed.selected ? 1 : 2);

const empty: ConditionsFeed[] = [];
/** A feed of many countries, or of none in particular. */
const NO_COUNTRY = "none";

/** Every feed of the installed release: find some, see how they stand and decide about them. */
export function FeedsTab({ administration }: { administration: ConditionsAdministration }) {
  const t = useTranslations("adminConditions");
  const { interval: every } = useAmounts();
  const locale = useLocale();
  const errorText = useConditionsError();
  const { queries } = useConditionsAdmin();
  const { review, act } = useConditionsActions();
  const { params, update } = useAdminQueryState();
  const query = useQuery(queries.feeds());
  const feeds = query.data ?? empty;
  const standing = useQuery(queries.status()).data?.feeds;
  const denied = useMemo(
    () => new Set(standing?.flatMap((feed) => (feed.denied ? [feed.id] : []))),
    [standing],
  );
  const [search, setSearch] = useState("");
  const [domain, setDomain] = useState("all");
  const [country, setCountry] = useState("all");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const stand = STANDS.find((name) => name === params.get("filter"));
  const open = params.get("source");

  const regions = useMemo(() => new Intl.DisplayNames([locale], { type: "region" }), [locale]);
  const countryName = (code: string) => (/^[A-Z]{2}$/.test(code) ? regions.of(code) : null) ?? code;
  const domains = useMemo(() => [...new Set(feeds.map((feed) => feed.domain))].sort(), [feeds]);
  const countries = [...new Set(feeds.flatMap(({ country: code }) => code ?? []))].sort((a, b) =>
    countryName(a).localeCompare(countryName(b), locale),
  );
  const ranked = useMemo(() => feeds.toSorted((a, b) => rank(a) - rank(b)), [feeds]);
  const filtered = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return ranked.filter((feed) => {
      const text = `${feed.id} ${feed.name} ${feed.operator} ${feed.product}`.toLowerCase();
      return (
        words.every((word) => text.includes(word)) &&
        (!stand || stands(feed, stand)) &&
        (domain === "all" || feed.domain === domain) &&
        (country === "all" || feed.country === country)
      );
    });
  }, [ranked, search, stand, domain, country]);
  const { paged, paginationProps } = useClientPagination(filtered);

  /** Only what is listed now: a filter must not hide what an action would touch. */
  const chosen = filtered.filter((feed) => selected.has(feed.id));
  const ids = (list: readonly ConditionsFeed[]) => list.map((feed) => feed.id);
  const choose = (list: readonly string[], on: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      for (const id of list) on ? next.add(id) : next.delete(id);
      return next;
    });
  const clear = () => setSelected(new Set());

  const reviewFeeds = (
    title: string,
    list: readonly ConditionsFeed[],
    change: NonNullable<ConditionsChange["feeds"]>[string],
  ) =>
    review(title, { change: { feeds: Object.fromEntries(ids(list).map((id) => [id, change])) } });
  const approvable = chosen.filter((feed) =>
    ["not_selected", "review_required"].includes(feed.state),
  );
  const pausable = chosen.filter((feed) => feed.selected && feed.blocked !== "paused");
  const paused = chosen.filter((feed) => feed.blocked === "paused");
  const inSelection = chosen.filter((feed) => feed.selected);
  const toHeavy = inSelection.filter((feed) => feed.role === "primary");
  const toPrimary = inSelection.filter((feed) => feed.role === "heavy");
  const heavyReady = administration.heavy.state === "enabled";

  const resetFilters = () => {
    setSearch("");
    setDomain("all");
    setCountry("all");
    update({ filter: null }, "replace");
  };
  /** What to do with the answer, or the record, of a decision about feeds. */
  const done = (message: string) => (decision: ConditionsDecision) => {
    inForce(decision, t);
    return message;
  };
  const pause = () => {
    const settle = done(t("feeds.pausedDone", { count: pausable.length }));
    act({
      title: t("feeds.pause", { count: pausable.length }),
      message: t("feeds.pauseNote", { feeds: ids(pausable).join(", ") }),
      confirmLabel: t("action.pause"),
      onDone: clear,
      run: async (admin, given) =>
        settle(
          unwrapAdminResponse(
            await pauseConditionsFeeds({ ids: ids(pausable), ...given }, admin.write),
          ),
        ),
      found: settle,
    });
  };
  const resume = () => {
    const settle = done(t("feeds.resumedDone", { count: paused.length }));
    act({
      title: t("feeds.resume", { count: paused.length }),
      message: t("feeds.resumeNote", { feeds: ids(paused).join(", ") }),
      confirmLabel: t("action.resume"),
      onDone: clear,
      // As listed here: the service refuses it for a feed somebody stopped again since.
      run: async (admin, given) =>
        settle(
          unwrapAdminResponse(
            await resumeConditionsFeeds(
              { feeds: paused.map(({ id, version }) => ({ id, version })), ...given },
              admin.write,
            ),
          ),
        ),
      found: settle,
    });
  };
  const deny = () => {
    const denied = (count: number, revision: number | undefined) =>
      t("feeds.deniedDone", { count, revision: String(revision ?? "—") });
    act({
      title: t("feeds.deny", { count: chosen.length }),
      message: t("feeds.denyNote", { feeds: ids(chosen).join(", ") }),
      confirmLabel: t("action.deny"),
      risky: true,
      onDone: clear,
      run: async (admin, given) => {
        const answer = unwrapAdminResponse(
          await denyConditionsFeeds({ ids: ids(chosen), ...given }, admin.write),
        );
        return denied(answer.denied.length, answer.revision);
      },
      found: (decision) => {
        const { result, revision } = inForce(decision, t);
        return denied(result.denied?.length ?? 0, revision);
      },
    });
  };
  const pageIds = ids(paged);
  const onPage = pageIds.filter((id) => selected.has(id)).length;
  return (
    <Stack sx={{ gap: 2 }}>
      <Paper component="section" variant="outlined" sx={{ p: 1.5 }} aria-label={t("feeds.filters")}>
        <CatalogFilters
          label={t("feeds.search")}
          placeholder={t("feeds.searchHint")}
          value={search}
          onChange={setSearch}
          onClear={resetFilters}
          filtered={!!search || !!stand || domain !== "all" || country !== "all"}
          applied={[
            stand ? t("feeds.stand", { stand }) : "",
            domain === "all" ? "" : t("domain", { domain }),
            country === "all" ? "" : countryName(country),
          ]}
        >
          <TextField
            select
            size="small"
            label={t("feeds.standing")}
            value={stand ?? "all"}
            onChange={({ target }) =>
              update({ filter: target.value === "all" ? null : target.value }, "replace")
            }
          >
            <MenuItem value="all">{t("feeds.all")}</MenuItem>
            {STANDS.map((name) => (
              <MenuItem key={name} value={name}>
                {t("feeds.stand", { stand: name })}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            select
            size="small"
            label={t("feeds.kind")}
            value={domain}
            onChange={({ target }) => setDomain(target.value)}
          >
            <MenuItem value="all">{t("feeds.all")}</MenuItem>
            {domains.map((name) => (
              <MenuItem key={name} value={name}>
                {t("domain", { domain: name })}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            select
            size="small"
            label={t("feeds.country")}
            value={country}
            onChange={({ target }) => setCountry(target.value)}
          >
            <MenuItem value="all">{t("feeds.all")}</MenuItem>
            {countries.map((code) => (
              <MenuItem key={code} value={code}>
                {countryName(code)}
              </MenuItem>
            ))}
          </TextField>
        </CatalogFilters>
      </Paper>
      {query.isError && (
        <ErrorState message={errorText(query.error)} onRetry={() => void query.refetch()} />
      )}
      <AdminTableSurface
        title={t("feeds.title")}
        description={
          <span role="status">
            {t("feeds.count", { shown: filtered.length, total: feeds.length })}
          </span>
        }
        pagination={<AdminTablePagination {...paginationProps} />}
        toolbar={
          chosen.length > 0 ? (
            <Stack
              direction="row"
              role="group"
              aria-label={t("feeds.selected", { count: chosen.length })}
              sx={{ gap: 1, flexWrap: "wrap", alignItems: "center" }}
            >
              <Typography variant="body2">
                {t("feeds.selected", { count: chosen.length })}
              </Typography>
              {approvable.length > 0 && (
                <Button
                  size="small"
                  variant="contained"
                  onClick={() => reviewFeeds(t("action.approve"), approvable, {})}
                >
                  {t("feeds.approve", { count: approvable.length })}
                </Button>
              )}
              {pausable.length > 0 && (
                <Button size="small" onClick={pause}>
                  {t("feeds.pause", { count: pausable.length })}
                </Button>
              )}
              {paused.length > 0 && (
                <Button size="small" onClick={resume}>
                  {t("feeds.resume", { count: paused.length })}
                </Button>
              )}
              {heavyReady && toHeavy.length > 0 && (
                <Button
                  size="small"
                  onClick={() =>
                    reviewFeeds(t("action.toHeavy"), toHeavy, { role: "heavy", approve: false })
                  }
                >
                  {t("feeds.toHeavy", { count: toHeavy.length })}
                </Button>
              )}
              {toPrimary.length > 0 && (
                <Button
                  size="small"
                  onClick={() =>
                    reviewFeeds(t("action.toPrimary"), toPrimary, {
                      role: "primary",
                      approve: false,
                    })
                  }
                >
                  {t("feeds.toPrimary", { count: toPrimary.length })}
                </Button>
              )}
              {inSelection.length > 0 && (
                <Button
                  size="small"
                  onClick={() => reviewFeeds(t("action.deselect"), inSelection, null)}
                >
                  {t("feeds.deselect", { count: inSelection.length })}
                </Button>
              )}
              <Button size="small" color="error" onClick={deny}>
                {t("feeds.deny", { count: chosen.length })}
              </Button>
              <Button size="small" color="inherit" onClick={clear}>
                {t("feeds.clearSelection")}
              </Button>
            </Stack>
          ) : undefined
        }
      >
        <AdminCatalogTable
          label={t("feeds.title")}
          loading={query.isPending}
          columns={{
            leading: (
              <Checkbox
                size="small"
                checked={paged.length > 0 && onPage === paged.length}
                indeterminate={onPage > 0 && onPage < paged.length}
                onChange={(event) => choose(pageIds, event.target.checked)}
                slotProps={{ input: { "aria-label": t("feeds.selectPage") } }}
              />
            ),
            name: t("feed"),
            status: t("feeds.standing"),
            details: t("feeds.about"),
            meta: t("polledBy"),
          }}
        >
          {query.data && paged.length === 0 && (
            <TableEmptyState colSpan={5} message={t("feeds.none")} />
          )}
          {paged.map((feed) => (
            <AdminCatalogRow
              key={feed.id}
              selected={selected.has(feed.id)}
              leading={
                <Checkbox
                  size="small"
                  checked={selected.has(feed.id)}
                  onChange={(event) => choose([feed.id], event.target.checked)}
                  slotProps={{ input: { "aria-label": t("feeds.select", { feed: feed.name }) } }}
                />
              }
              name={
                <AdminCatalogIdentity id={feed.id}>
                  <Link
                    component="button"
                    type="button"
                    underline="hover"
                    color="inherit"
                    onClick={() => update({ source: feed.id })}
                    sx={{ textAlign: "left", font: "inherit" }}
                  >
                    {feed.name}
                  </Link>
                </AdminCatalogIdentity>
              }
              status={<FeedStateChip feed={feed} denied={denied.has(feed.id)} />}
              details={
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                  {t("feeds.facts", {
                    domain: feed.domain,
                    product: feed.product,
                    country: feed.country ? countryName(feed.country) : NO_COUNTRY,
                    access: feed.blocked === "received" ? feed.blocked : feed.accessMode,
                    interval: every(feed.cadenceSec),
                  })}
                </Typography>
              }
              meta={
                <Typography variant="caption">
                  {feed.selected && feed.blocked !== "received"
                    ? t("role", { role: feed.role })
                    : "—"}
                </Typography>
              }
            />
          ))}
        </AdminCatalogTable>
      </AdminTableSurface>
      {!heavyReady &&
        feeds.some(
          (feed) => feed.selected && feed.role === "heavy" && feed.blocked !== "received",
        ) && <Alert severity="warning">{t("heavy.assignedOff")}</Alert>}
      <Box>
        {open && (
          <FeedDialog
            key={open}
            id={open}
            administration={administration}
            onClose={() => update({ source: null }, "replace")}
          />
        )}
      </Box>
    </Stack>
  );
}
