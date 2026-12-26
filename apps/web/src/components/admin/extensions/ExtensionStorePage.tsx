"use client";

import AddIcon from "@mui/icons-material/Add";
import BlockIcon from "@mui/icons-material/Block";
import CheckCircleIcon from "@mui/icons-material/CheckCircleOutlineOutlined";
import DeleteIcon from "@mui/icons-material/Delete";
import ServicesIcon from "@mui/icons-material/Dns";
import ExtensionIcon from "@mui/icons-material/Extension";
import GppBadIcon from "@mui/icons-material/GppBad";
import PauseCircleIcon from "@mui/icons-material/PauseCircleOutlineOutlined";
import RefreshIcon from "@mui/icons-material/Refresh";
import SettingsIcon from "@mui/icons-material/Settings";
import StarIcon from "@mui/icons-material/Star";
import TerminalIcon from "@mui/icons-material/Terminal";
import VerifiedIcon from "@mui/icons-material/Verified";
import WarningIcon from "@mui/icons-material/WarningAmber";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Card from "@mui/material/Card";
import CardContent from "@mui/material/CardContent";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import FormControl from "@mui/material/FormControl";
import FormControlLabel from "@mui/material/FormControlLabel";
import Grid from "@mui/material/Grid";
import IconButton from "@mui/material/IconButton";
import InputLabel from "@mui/material/InputLabel";
import Link from "@mui/material/Link";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
import Switch from "@mui/material/Switch";
import Tab from "@mui/material/Tab";
import Table from "@mui/material/Table";
import TableBody from "@mui/material/TableBody";
import TableCell from "@mui/material/TableCell";
import TableContainer from "@mui/material/TableContainer";
import TableHead from "@mui/material/TableHead";
import TableRow from "@mui/material/TableRow";
import Tabs from "@mui/material/Tabs";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { safeHref } from "@openmapx/core";
import type {
  AdminExtensionCatalogEntry,
  AdminInstalledExtension,
} from "@openmapx/core/api-contracts";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useId, useRef, useState } from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import Dialog from "@/components/ui/Dialog";
import {
  useAddExtensionSource,
  useExtensionCatalog,
  useExtensionSources,
  useInstalledExtensions,
  useRefreshExtensionCatalog,
  useRemoveExtensionSource,
  useRetainedExtensions,
  useSaveCatalogSource,
  useSetExtensionPrereleases,
} from "@/hooks/useExtensions";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { AdminRequestError, adminErrorText } from "@/lib/admin/adminRequestError";
import { useAdminMutationOwner } from "@/lib/admin/useAdminMutationOwner";
import { useAdminTab } from "@/lib/admin/useAdminQueryState";
import { AdminPageHeader } from "../shared/AdminPageHeader";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { useAdminToast } from "../shared/AdminToast";
import { InventoryTable } from "../shared/InventoryTable";
import { TableSearchField, TableToolbar } from "../shared/TableToolbar";
import { useClientPagination } from "../shared/tableHooks";
import { InstallOnHost, ManageOnHostDialog, PurgeOnHost } from "./ExtensionHostCommands";
import { ExtensionSettingsDialog } from "./ExtensionSettingsDialog";
import { AdvisoryText, SecurityChip } from "./extensionSecurity";
import { StandaloneIntegrationsPanel } from "./StandaloneIntegrationsPanel";

type Trust = AdminInstalledExtension["sourceTrust"];

function TrustChip({ trust }: { trust?: Trust }) {
  const t = useTranslations("adminExtensions");
  const [label, tooltip, chip] =
    trust === "built-in"
      ? [
          t("builtIn"),
          t("trustBuiltInTooltip"),
          <Chip key="chip" size="small" label={t("builtIn")} color="default" variant="outlined" />,
        ]
      : trust === "verified"
        ? [
            t("verified"),
            t("trustVerifiedTooltip"),
            <Chip
              key="chip"
              size="small"
              icon={<VerifiedIcon />}
              label={t("verified")}
              color="success"
            />,
          ]
        : [
            t("community"),
            t("trustCommunityTooltip"),
            <Chip
              key="chip"
              size="small"
              label={t("community")}
              color="warning"
              variant="outlined"
            />,
          ];
  return (
    <Tooltip title={tooltip} describeChild>
      <Box
        component="span"
        role="img"
        tabIndex={0}
        aria-label={label}
        sx={{ display: "inline-flex" }}
      >
        {chip}
      </Box>
    </Tooltip>
  );
}

/** Release notes as a link that opens in a new tab; only an https link becomes one. */
function WhatsNewLink({ changelog }: { changelog: string | null | undefined }) {
  const t = useTranslations("adminExtensions");
  if (!changelog?.startsWith("https://")) return null;
  return (
    <Link
      href={safeHref(changelog)}
      target="_blank"
      rel="noopener noreferrer"
      variant="caption"
      sx={{ ml: 1, whiteSpace: "nowrap" }}
    >
      {t("whatsNew")}
    </Link>
  );
}

/** Whether the store offers an extension's pre-releases; saved per extension at once. */
function PrereleaseSwitch({ id, checked, name }: { id: string; checked: boolean; name: string }) {
  const t = useTranslations("adminExtensions");
  const save = useSetExtensionPrereleases();
  return (
    <>
      <FormControlLabel
        sx={{ ml: 0 }}
        control={
          <Switch
            size="small"
            checked={save.isPending ? (save.variables?.show ?? checked) : checked}
            disabled={save.isPending}
            onChange={(event) => {
              save.mutate({ id, show: event.target.checked });
            }}
            slotProps={{ input: { role: "switch" } }}
          />
        }
        label={
          <Typography variant="caption" sx={{ whiteSpace: "nowrap" }}>
            {t("showPrereleases")}
          </Typography>
        }
      />
      {save.error && <Alert severity="error">{prereleaseRefusalText(t, name, save.error)}</Alert>}
    </>
  );
}

/**
 * What the catalogue list actually read, and how current the revocation list
 * behind it is: an older catalogue, none of OpenMapX's at all, a revocation
 * list that could not be read since a given time, or a daily check turned off.
 */
function CatalogNotices({
  catalog,
}: {
  catalog: NonNullable<ReturnType<typeof useExtensionCatalog>["data"]>;
}) {
  const t = useTranslations("adminExtensions");
  const format = useAdminFormat();
  const checkedAt = catalog.revocationCheckedAt;
  const date = checkedAt ? `${format.dateTime(checkedAt)} (${format.relative(checkedAt)})` : null;
  return (
    <>
      {catalog.catalogSource.read === "pinned-fallback" && (
        <Alert severity="warning">{t("catalogFallback")}</Alert>
      )}
      {catalog.catalogSource.read === "unavailable" && (
        <Alert severity="warning">{t("catalogDefaultUnavailable")}</Alert>
      )}
      {catalog.revocationDataStale && (
        <Alert severity="warning">
          {date ? t("revocationDataStaleSince", { date }) : t("revocationDataNeverRead")}
        </Alert>
      )}
      {!catalog.revocationCheckEnabled && (
        <Alert severity="info" variant="outlined">
          {date ? t("revocationCheckOff", { date }) : t("revocationCheckOffNever")}
        </Alert>
      )}
    </>
  );
}

function ComponentChips({ services, integrations }: { services: number; integrations: number }) {
  const t = useTranslations("adminExtensions");
  return (
    <Stack direction="row" sx={{ gap: 0.5, flexWrap: "wrap" }}>
      {services > 0 && (
        <Chip
          size="small"
          icon={<ServicesIcon />}
          label={t("servicesCount", { services })}
          variant="outlined"
        />
      )}
      {integrations > 0 && (
        <Chip
          size="small"
          icon={<ExtensionIcon />}
          label={t("integrationsCount", { integrations })}
          variant="outlined"
        />
      )}
    </Stack>
  );
}

/** UI sessions retire synchronously, even when a form goes A→B→A before acknowledgement.
 * Domain effects are intentionally owned by mutationFn/the layout, not these callbacks.
 */
function useExtensionUiSession() {
  const t = useTranslations("adminExtensions");
  const binding = useActivityClient();
  const owner = useAdminMutationOwner(binding.client, binding.apiUrl);
  const generation = useRef(0);
  const retire = useCallback(() => {
    generation.current++;
  }, []);
  const capture = useCallback(() => {
    const session = generation.current;
    return () => owner.active && generation.current === session;
  }, [owner]);
  /** The server's own message when it sent one, otherwise the catalogue's wording. */
  const errorText = useCallback(
    (error: unknown, fallback?: string) =>
      adminErrorText(
        error,
        error instanceof AdminRequestError && error.unconfirmed
          ? t("requestUnconfirmed")
          : (fallback ?? t("extensionRequestFailed")),
      ),
    [t],
  );
  return { binding, owner, retire, capture, errorText };
}

function EntryWarnings({ entry: e }: { entry: AdminExtensionCatalogEntry }) {
  const t = useTranslations("adminExtensions");
  return (
    <>
      {" "}
      {e.status === "revoked" && <Alert severity="error">{t("revoked")}</Alert>}
      {e.status === "stale-revocation-data" && (
        <Alert severity="warning">{t("securityStatusStaleRevocationData")}</Alert>
      )}
      {e.removed && <Alert severity="error">{t("delisted", { delisting: e.removed })}</Alert>}
      {e.critical && (
        <Alert severity="error">{t("securityAdvisory", { advisory: e.critical.reason })}</Alert>
      )}
      {e.installedCritical && !e.critical && (
        <Alert severity="error">
          {t("installedVersionSecurityAdvisory", {
            advisory: e.installedCritical.reason,
          })}
        </Alert>
      )}
      {!e.compatible && (
        <Alert severity="warning">
          {t("requiresPlatform", {
            minPlatform: e.minPlatform ?? "",
            platformVersion: e.platformVersion,
          })}
        </Alert>
      )}
    </>
  );
}
function BrowseTab({ onInstalled }: { onInstalled: () => void }) {
  const t = useTranslations("adminExtensions");
  const showToast = useAdminToast();
  const ui = useExtensionUiSession();
  const [q, setQ] = useState("");
  const [trust, setTrust] = useState("");
  const [type, setType] = useState("");
  const { data, isLoading, isError } = useExtensionCatalog({ q, trust, type });
  const refresh = useRefreshExtensionCatalog();
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const entries = data?.entries ?? [];
  const [detailId, setDetailId] = useState<string | null>(null);
  const selected = entries.find((entry) => entry.id === detailId);
  const common = useTranslations("common");

  return (
    <Stack sx={{ gap: 2 }}>
      <Paper variant="outlined" sx={{ p: 1.25 }}>
        <TableToolbar>
          <TableSearchField value={q} onChange={setQ} placeholder={t("searchExtensions")} />
          <FormControl size="small" sx={{ minWidth: 130 }}>
            <InputLabel id="admin-trust-label">{t("trust")}</InputLabel>
            <Select
              labelId="admin-trust-label"
              label={t("trust")}
              value={trust}
              onChange={(e) => setTrust(e.target.value)}
            >
              <MenuItem value="">{t("all")}</MenuItem>
              <MenuItem value="verified">{t("verified")}</MenuItem>
              <MenuItem value="community">{t("community")}</MenuItem>
            </Select>
          </FormControl>
          <FormControl size="small" sx={{ minWidth: 130 }}>
            <InputLabel id="admin-type-label">{t("type")}</InputLabel>
            <Select
              labelId="admin-type-label"
              label={t("type")}
              value={type}
              onChange={(e) => setType(e.target.value)}
            >
              <MenuItem value="">{t("all")}</MenuItem>
              <MenuItem value="service">{t("services")}</MenuItem>
              <MenuItem value="integration">{t("integrations")}</MenuItem>
            </Select>
          </FormControl>
          <Box sx={{ flexGrow: 1 }} />
          <Tooltip title={t("refreshCatalog")}>
            <IconButton
              size="small"
              aria-label={t("refreshCatalog")}
              onClick={() => {
                ui.retire();
                const current = ui.capture();
                setRefreshError(null);
                void refresh.mutateAsync().then(
                  (r) => {
                    if (current()) showToast(t("catalogRefreshed", { count: r.entries }));
                  },
                  (error) => {
                    if (current()) setRefreshError(ui.errorText(error));
                  },
                );
              }}
              disabled={refresh.isPending}
            >
              {refresh.isPending ? (
                <CircularProgress size={18} />
              ) : (
                <RefreshIcon fontSize="small" />
              )}
            </IconButton>
          </Tooltip>
        </TableToolbar>
        <Box sx={{ mt: 1 }}>
          <InstallOnHost />
        </Box>
      </Paper>

      {isLoading && (
        <Box sx={{ textAlign: "center", py: 6 }}>
          <CircularProgress />
        </Box>
      )}
      {isError && <Alert severity="error">{t("catalogUnavailable")}</Alert>}
      {refreshError && <Alert severity="error">{refreshError}</Alert>}
      {data && <CatalogNotices catalog={data} />}
      {!isLoading && !isError && entries.length === 0 && (
        <Alert severity="info" variant="outlined">
          {t.rich("noExtensionsFound", {
            file: "extension.json",
            code: (chunks) => <code>{chunks}</code>,
          })}
        </Alert>
      )}

      <Grid container spacing={2}>
        {entries.map((e) => (
          <Grid key={e.id} size={{ xs: 12, sm: 6, lg: 4 }}>
            <Card
              variant="outlined"
              sx={{
                height: "100%",
                borderColor: "transparent",
                overflowWrap: "anywhere",
                "&:hover, &:focus-within": { borderColor: "divider" },
              }}
            >
              <CardContent
                sx={{ display: "flex", flexDirection: "column", gap: 1, height: "100%" }}
              >
                <Stack direction="row" sx={{ alignItems: "center", gap: 1, flexWrap: "wrap" }}>
                  <Button
                    color="inherit"
                    aria-haspopup="dialog"
                    aria-label={t("inspectEntry", { name: e.name })}
                    sx={{
                      minWidth: 0,
                      flex: "1 1 10rem",
                      p: 0,
                      justifyContent: "flex-start",
                      fontWeight: 700,
                      textAlign: "left",
                      "&:hover": {
                        color: "primary.main",
                        bgcolor: "transparent",
                        textDecoration: "underline",
                      },
                    }}
                    onClick={() => setDetailId(e.id)}
                    startIcon={
                      e.components.services > 0 ? (
                        <ServicesIcon color="action" />
                      ) : (
                        <ExtensionIcon color="action" />
                      )
                    }
                  >
                    {e.name}
                  </Button>
                  {e.featured && (
                    <Tooltip title={t("featured")}>
                      <StarIcon fontSize="small" color="warning" />
                    </Tooltip>
                  )}
                  {e.prerelease && (
                    <Chip
                      size="small"
                      color="secondary"
                      variant="outlined"
                      label={t("prereleaseChip")}
                    />
                  )}
                  <TrustChip trust={e.trust} />
                </Stack>
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                  {[e.version ? `v${e.version}` : t("versionUnknown"), e.author]
                    .filter(Boolean)
                    .join(", ")}
                  <WhatsNewLink changelog={e.changelog} />
                </Typography>
                <Typography
                  variant="caption"
                  sx={{ color: "text.secondary", overflowWrap: "anywhere" }}
                >
                  {t("extensionId", { id: e.id })}
                </Typography>
                {e.summary && (
                  <Typography variant="body2" sx={{ color: "text.secondary" }}>
                    {e.summary}
                  </Typography>
                )}
                <Stack direction="row" sx={{ gap: 0.5, flexWrap: "wrap", alignItems: "center" }}>
                  {e.installed && (
                    <Chip
                      size="small"
                      color={e.hasUpdate ? "info" : "default"}
                      variant="outlined"
                      icon={<CheckCircleIcon />}
                      label={e.hasUpdate ? t("installedUpdateAvailable") : t("installed")}
                    />
                  )}
                  <ComponentChips
                    services={e.components.services}
                    integrations={e.components.integrations}
                  />
                </Stack>
                {(e.prereleaseAvailable || e.showPrereleases) && (
                  <PrereleaseSwitch id={e.id} checked={e.showPrereleases} name={e.name} />
                )}
                <EntryWarnings entry={e} />
              </CardContent>
            </Card>
          </Grid>
        ))}
      </Grid>
      {selected && (
        <Dialog
          open
          onClose={() => setDetailId(null)}
          fullWidth
          maxWidth="sm"
          aria-labelledby="extension-details-title"
        >
          <DialogTitle id="extension-details-title" sx={{ overflowWrap: "anywhere" }}>
            {selected.name}
          </DialogTitle>
          <DialogContent>
            <Stack sx={{ gap: 1.5, overflowWrap: "anywhere" }}>
              <Stack direction="row" sx={{ gap: 1, alignItems: "center", flexWrap: "wrap" }}>
                <TrustChip trust={selected.trust} />
                <Typography variant="body2">
                  {[
                    selected.author,
                    selected.version ? `v${selected.version}` : t("versionUnknown"),
                  ]
                    .filter(Boolean)
                    .join(", ")}
                </Typography>
                <WhatsNewLink changelog={selected.changelog} />
              </Stack>
              <Typography variant="body2" component="code" sx={{ userSelect: "all" }}>
                {t("extensionId", { id: selected.id })}
              </Typography>
              {selected.summary && <Typography variant="body2">{selected.summary}</Typography>}
              <ComponentChips
                services={selected.components.services}
                integrations={selected.components.integrations}
              />
              {selected.installed && (
                <Typography variant="body2">
                  {t("installedVersionLabel", {
                    version: selected.installedVersion ?? t("versionUnknown"),
                  })}
                  {selected.hasUpdate &&
                    selected.version &&
                    ` ${t("latestVersion", { latestVersion: selected.version })}`}
                </Typography>
              )}
              {data && <CatalogNotices catalog={data} />}
              <EntryWarnings entry={selected} />
              {!isError &&
                selected.compatible &&
                !selected.installed &&
                !selected.removed &&
                !selected.critical &&
                selected.status !== "revoked" && <InstallOnHost />}
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setDetailId(null)}>{common("close")}</Button>
            {selected.installed && (
              <Button variant="outlined" onClick={onInstalled}>
                {t("reviewInstalled")}
              </Button>
            )}
          </DialogActions>
        </Dialog>
      )}
    </Stack>
  );
}

/**
 * A refused pre-release choice, named for its extension, with the server's
 * reason when it gave one.
 */
function prereleaseRefusalText(
  t: ReturnType<typeof useTranslations<"adminExtensions">>,
  name: string,
  error: unknown,
) {
  const title = t("prereleaseRefused", { name });
  if (!(error instanceof AdminRequestError)) return title;
  const detail = error.unconfirmed ? t("requestUnconfirmed") : error.detail;
  return detail ? `${title}: ${detail}` : title;
}

/** A security advisory covers the installed version, whether the feed or the catalogue named it. */
const isAdvised = (ext: AdminInstalledExtension) =>
  ext.critical !== null || ext.advisoryKey !== null;

/** The state of an installed extension in words, with an icon, so it never rests on colour alone. */
function ExtensionStateChip({ ext }: { ext: AdminInstalledExtension }) {
  const t = useTranslations("adminExtensions");
  if (ext.enabled && ext.incompatible)
    return (
      <Chip
        size="small"
        color="error"
        icon={<WarningIcon />}
        label={t("stateEnabledIncompatible")}
      />
    );
  if (ext.enabled)
    return isAdvised(ext) ? (
      <Chip size="small" color="error" icon={<WarningIcon />} label={t("stateEnabledAdvisory")} />
    ) : (
      <Chip
        size="small"
        color="success"
        variant="outlined"
        icon={<CheckCircleIcon />}
        label={t("stateEnabled")}
      />
    );
  if (ext.incompatible)
    return (
      <Chip
        size="small"
        color="warning"
        icon={<BlockIcon />}
        label={t("stateDisabledIncompatible")}
      />
    );
  if (isAdvised(ext))
    return (
      <Chip size="small" color="error" icon={<GppBadIcon />} label={t("stateDisabledAdvisory")} />
    );
  return (
    <Chip size="small" variant="outlined" icon={<PauseCircleIcon />} label={t("stateDisabled")} />
  );
}

/** Why a row is in its state and what the operator can do about it on the host. */
function ExtensionStateDetail({ ext }: { ext: AdminInstalledExtension }) {
  const t = useTranslations("adminExtensions");
  const incompatibleHint = ext.enabled ? "incompatibleEnabledHint" : "incompatibleHint";
  if (!isAdvised(ext))
    return ext.incompatible ? (
      <Typography variant="caption" component="p" sx={{ mt: 0.5, color: "text.secondary" }}>
        {t(incompatibleHint)}
      </Typography>
    ) : null;
  const hint = ext.incompatible
    ? incompatibleHint
    : ext.enabled
      ? "advisoryRunningHint"
      : "advisoryDisabledHint";
  return (
    <Box sx={{ mt: 0.5, maxWidth: 360 }}>
      {ext.critical ? (
        <AdvisoryText reason={ext.critical.reason} maxVersion={ext.critical.maxVersion ?? null} />
      ) : (
        <Typography variant="body2">{t("advisoryReasonUnavailable")}</Typography>
      )}
      <Typography variant="caption" component="p" sx={{ color: "text.secondary" }}>
        {t(hint)}
      </Typography>
    </Box>
  );
}

/** The data uninstalled extensions left behind, and how to delete it on the host. */
function RetainedData({
  retained,
  failed,
}: {
  retained: readonly { extensionId: string }[];
  failed: boolean;
}) {
  const t = useTranslations("adminExtensions");
  if (!failed && retained.length === 0) return null;
  return (
    <Box component="section" aria-label={t("retainedTitle")} sx={{ mt: 3 }}>
      <AdminTableSurface title={t("retainedTitle")} description={t("retainedDescription")}>
        {failed ? (
          <Alert severity="warning">{t("retainedLoadFailed")}</Alert>
        ) : (
          <>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>{t("extension")}</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {retained.map(({ extensionId }) => (
                    <TableRow key={extensionId} hover>
                      <TableCell sx={{ overflowWrap: "anywhere" }}>{extensionId}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
            <Box sx={{ px: 2, py: 1.5 }}>
              <PurgeOnHost />
            </Box>
          </>
        )}
      </AdminTableSurface>
    </Box>
  );
}

function InstalledTab() {
  const t = useTranslations("adminExtensions");
  const format = useFormatter();
  const { data, isLoading, isError } = useInstalledExtensions();
  const retained = useRetainedExtensions();
  const rows = data?.extensions ?? [];
  const { paged, paginationProps } = useClientPagination(rows, 25);
  const [settingsOf, setSettingsOf] = useState<AdminInstalledExtension | null>(null);
  const [hostCommandsOf, setHostCommandsOf] = useState<AdminInstalledExtension | null>(null);
  const list = (names: string[]) => format.list(names, { type: "conjunction" });
  const incompatible = rows.filter((row) => row.incompatible).map((row) => row.name);
  const runningAdvised = rows.filter((row) => row.enabled && isAdvised(row)).map((row) => row.name);

  if (isLoading)
    return (
      <Box sx={{ textAlign: "center", py: 6 }}>
        <CircularProgress />
      </Box>
    );
  if (isError && !data)
    return <Alert severity="error">{t("failedToLoadInstalledExtensions")}</Alert>;

  const retainedSection = (
    <RetainedData
      retained={retained.data?.retained ?? []}
      failed={retained.isError && !retained.data}
    />
  );
  if (!isError && rows.length === 0)
    return (
      <>
        <Alert severity="info" variant="outlined">
          {t("noExtensionsInstalledYetBrowse")}
        </Alert>
        {retainedSection}
      </>
    );

  return (
    <>
      {isError && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          {t("failedToRefreshInstalledExtensions")}
        </Alert>
      )}
      {!isError && runningAdvised.length > 0 && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {t("runningAdvisory", { count: runningAdvised.length, names: list(runningAdvised) })}
        </Alert>
      )}
      {!isError && incompatible.length > 0 && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          {t("incompatibleInstalled", {
            count: incompatible.length,
            names: list(incompatible),
          })}
        </Alert>
      )}
      <AdminTableSurface
        pagination={<AdminTablePagination {...paginationProps} count={rows.length} />}
      >
        <InventoryTable
          label={t("installed")}
          columns={[
            t("extension"),
            t("statusColumn"),
            t("trust"),
            t("versionColumn"),
            t("components"),
            t("actions"),
          ]}
        >
          {paged.map((ext) => (
            <TableRow role="row" key={ext.id} hover>
              <TableCell role="cell">
                <Typography variant="body2" sx={{ fontWeight: 600 }}>
                  {ext.name}
                </Typography>
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                  {ext.id}
                </Typography>
              </TableCell>
              <TableCell
                role="cell"
                data-label={t("statusColumn")}
                sx={{
                  maxWidth: 300,
                  // A long state wraps inside its chip instead of widening the table.
                  "& .MuiChip-root": { height: "auto", maxWidth: "100%", py: 0.25 },
                  "& .MuiChip-label": { whiteSpace: "normal" },
                }}
              >
                <ExtensionStateChip ext={ext} />
                <ExtensionStateDetail ext={ext} />
              </TableCell>
              <TableCell role="cell" data-label={t("trust")}>
                <TrustChip trust={ext.sourceTrust} />
              </TableCell>
              <TableCell role="cell" data-label={t("versionColumn")}>
                {ext.installedVersion}
                {(isError || ext.hasUpdate === null) && (
                  <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>
                    {t("updateStatusUnavailable")}
                  </Typography>
                )}
                {!isError && ext.hasUpdate === true && (
                  <Chip
                    size="small"
                    color="info"
                    variant="outlined"
                    label={t("latestVersion", { latestVersion: ext.latestVersion ?? "" })}
                    sx={{ ml: 1 }}
                  />
                )}
                <WhatsNewLink changelog={ext.changelog} />
                {!isError && (ext.prereleaseAvailable || ext.showPrereleases) && (
                  <Box>
                    <PrereleaseSwitch id={ext.id} checked={ext.showPrereleases} name={ext.name} />
                  </Box>
                )}
              </TableCell>
              <TableCell role="cell" data-label={t("components")}>
                <Stack sx={{ gap: 0.5 }}>
                  {ext.components.map((c) => (
                    <Stack
                      key={`${c.kind}:${c.componentId}`}
                      direction="row"
                      sx={{ gap: 0.5, alignItems: "center" }}
                    >
                      <Chip
                        size="small"
                        variant="outlined"
                        icon={c.kind === "service" ? <ServicesIcon /> : <ExtensionIcon />}
                        label={c.componentId}
                      />
                      {c.securityRating && <SecurityChip rating={c.securityRating} />}
                    </Stack>
                  ))}
                </Stack>
              </TableCell>
              <TableCell role="cell" align="right">
                <Stack direction="row" sx={{ gap: 0.5, justifyContent: "flex-end" }}>
                  {ext.hasSettings && (
                    <Tooltip title={t("settingsOfName", { name: ext.name })}>
                      <IconButton
                        size="small"
                        aria-label={t("settingsOfName", { name: ext.name })}
                        onClick={() => setSettingsOf(ext)}
                      >
                        <SettingsIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                  )}
                  <Tooltip title={t("hostCommandsOf", { name: ext.name })}>
                    <IconButton
                      size="small"
                      aria-label={t("hostCommandsOf", { name: ext.name })}
                      onClick={() => setHostCommandsOf(ext)}
                    >
                      <TerminalIcon fontSize="small" />
                    </IconButton>
                  </Tooltip>
                </Stack>
              </TableCell>
            </TableRow>
          ))}
        </InventoryTable>
      </AdminTableSurface>
      {retainedSection}
      <ManageOnHostDialog ext={hostCommandsOf} onClose={() => setHostCommandsOf(null)} />
      {settingsOf && (
        <ExtensionSettingsDialog
          extensionId={settingsOf.id}
          extensionName={settingsOf.name}
          open
          onClose={() => setSettingsOf(null)}
        />
      )}
    </>
  );
}

/**
 * Which default catalogue the store reads, saved as `extensions.catalogSource`,
 * and what it read the last time; locked while the environment names the address.
 */
function DefaultCatalogMode() {
  const t = useTranslations("adminExtensions");
  const showToast = useAdminToast();
  const labelId = useId();
  const catalog = useExtensionCatalog({});
  const save = useSaveCatalogSource();
  const source = catalog.data?.catalogSource;
  if (!source) return null;
  const mode = save.isPending && save.variables ? save.variables : source.mode;
  // A select key of the message is one word.
  const read = source.read === "pinned-fallback" ? "fallback" : source.read;
  return (
    <Stack sx={{ gap: 0.5, mt: 1, maxWidth: 460 }}>
      <FormControl
        size="small"
        disabled={source.mode === "override" || save.isPending}
        sx={{ maxWidth: 320 }}
      >
        {/* Kept small: an overridden source shows its text with no value selected. */}
        <InputLabel id={labelId} shrink>
          {t("catalogSourceLabel")}
        </InputLabel>
        <Select
          labelId={labelId}
          label={t("catalogSourceLabel")}
          notched
          value={mode === "override" ? "" : mode}
          displayEmpty={mode === "override"}
          renderValue={(value) =>
            value === "pinned"
              ? t("catalogSourcePinned")
              : value === "latest"
                ? t("catalogSourceLatest")
                : t("catalogSourceOverride")
          }
          onChange={(event) => {
            const next = event.target.value as "latest" | "pinned";
            save.mutate(next, { onSuccess: () => showToast(t("catalogSourceSaved")) });
          }}
        >
          <MenuItem value="latest">{t("catalogSourceLatest")}</MenuItem>
          <MenuItem value="pinned">{t("catalogSourcePinned")}</MenuItem>
        </Select>
      </FormControl>
      {save.isError && <Alert severity="error">{t("catalogSourceSaveFailed")}</Alert>}
      <Typography variant="caption" sx={{ color: "text.secondary" }}>
        {t("catalogSourceRead", { read })}
      </Typography>
      <Typography variant="caption" sx={{ color: "text.secondary" }}>
        {t("catalogSourceHelp")}
      </Typography>
    </Stack>
  );
}

function SourcesTab() {
  const t = useTranslations("adminExtensions");
  const tCommon = useTranslations("common");
  const showToast = useAdminToast();
  const { data, isLoading, isError } = useExtensionSources();
  const ui = useExtensionUiSession();
  const adding = useRef(false);
  const add = useAddExtensionSource();
  const remove = useRemoveExtensionSource();
  const [removing, setRemoving] = useState<{ url: string; label: string } | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [label, setLabel] = useState("");
  const sources = data?.sources ?? [];

  return (
    <>
      <AdminTableSurface
        title={t("catalogSources")}
        description={t("catalogIndexesUsedToDiscover")}
        toolbar={
          <Button
            size="small"
            startIcon={<AddIcon />}
            variant="outlined"
            onClick={() => {
              ui.retire();
              setAddError(null);
              setOpen(true);
            }}
          >
            {t("addSource")}
          </Button>
        }
      >
        {isLoading ? (
          <Box sx={{ textAlign: "center", py: 4 }}>
            <CircularProgress />
          </Box>
        ) : isError ? (
          <Alert severity="error">{t("failedToLoadExtensionSources")}</Alert>
        ) : (
          <TableContainer>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>{t("label")}</TableCell>
                  <TableCell>{t("urlColumn")}</TableCell>
                  <TableCell>{t("trust")}</TableCell>
                  <TableCell align="right">{t("actions")}</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {sources.map((s) => (
                  <TableRow key={s.url} hover>
                    <TableCell>
                      {s.label}
                      {s.isDefault && <DefaultCatalogMode />}
                    </TableCell>
                    <TableCell sx={{ wordBreak: "break-all" }}>{s.url}</TableCell>
                    <TableCell>
                      {s.isDefault ? (
                        <Chip size="small" label={t("defaultCatalog")} />
                      ) : (
                        <Chip
                          size="small"
                          color="warning"
                          variant="outlined"
                          label={t("community")}
                        />
                      )}
                    </TableCell>
                    <TableCell align="right">
                      {!s.isDefault && (
                        <Tooltip title={t("removeSource")}>
                          <IconButton
                            size="small"
                            color="error"
                            disabled={remove.isPendingFor(s.url)}
                            aria-label={t("removeSource")}
                            onClick={() => {
                              setRemoveError(null);
                              setRemoving(s);
                            }}
                          >
                            <DeleteIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </AdminTableSurface>

      <ConfirmDialog
        open={!!removing}
        title={t("removeSource")}
        message={t("confirmCatalogRemoval", {
          name: removing?.label ?? "",
          url: removing?.url ?? "",
        })}
        confirmLabel={t("removeSource")}
        confirmColor="error"
        loading={!!removing && remove.isPendingFor(removing.url)}
        error={removeError}
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          if (!removing || remove.isPendingFor(removing.url)) return;
          const current = ui.capture();
          setRemoveError(null);
          void remove.mutateAsync(removing.url).then(
            () => {
              if (current()) {
                setRemoving(null);
                showToast(t("sourceRemoved"));
              }
            },
            (error) => {
              if (current()) setRemoveError(ui.errorText(error));
            },
          );
        }}
      />
      <Dialog
        open={open}
        onClose={() => {
          ui.retire();
          setOpen(false);
        }}
        fullWidth
        maxWidth="sm"
      >
        <DialogTitle>{t("addCatalogSource")}</DialogTitle>
        <DialogContent>
          <Alert severity="info" sx={{ mb: 2 }}>
            {t.rich("operatorSourceTrust", { strong: (chunks) => <strong>{chunks}</strong> })}
          </Alert>
          {addError && <Alert severity="error">{addError}</Alert>}
          <Stack sx={{ gap: 2, mt: 1 }}>
            <TextField
              label={t("label")}
              value={label}
              onChange={(e) => {
                ui.retire();
                setLabel(e.target.value);
              }}
              fullWidth
            />
            <TextField
              label={t("catalogUrlHttps")}
              value={url}
              onChange={(e) => {
                ui.retire();
                setUrl(e.target.value);
              }}
              placeholder="https://…/catalog.json"
              fullWidth
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => {
              ui.retire();
              setOpen(false);
            }}
          >
            {tCommon("cancel")}
          </Button>
          <Button
            variant="contained"
            disabled={!url.trim() || !label.trim() || add.isPending}
            onClick={() => {
              if (adding.current) return;
              setAddError(null);
              adding.current = true;
              const current = ui.capture();
              void add
                .mutateAsync({ url: url.trim(), label: label.trim() })
                .then(
                  () => {
                    if (!current()) return;
                    showToast(t("sourceAdded"));
                    ui.retire();
                    setOpen(false);
                    setUrl("");
                    setLabel("");
                  },
                  (error) => {
                    if (current()) setAddError(ui.errorText(error));
                  },
                )
                .finally(() => {
                  adding.current = false;
                });
            }}
          >
            {t("add")}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

function ExtensionStoreContent() {
  const t = useTranslations("adminExtensions");
  const [tab, setTab] = useAdminTab(["browse", "installed", "sources", "local"]);
  return (
    <Stack sx={{ gap: 2 }}>
      <AdminPageHeader title={t("extensions")} subtitle={t("browseInstallAndManageCommunity")} />
      <Tabs value={tab} onChange={(_, v) => setTab(v)} aria-label={t("extensionManagement")}>
        <Tab id="extensions-tab-0" aria-controls="extensions-panel-0" label={t("browse")} />
        <Tab id="extensions-tab-1" aria-controls="extensions-panel-1" label={t("installed")} />
        <Tab id="extensions-tab-2" aria-controls="extensions-panel-2" label={t("sources")} />
        <Tab
          id="extensions-tab-3"
          aria-controls="extensions-panel-3"
          label={t("localIntegrations")}
        />
      </Tabs>
      <div role="tabpanel" id={`extensions-panel-${tab}`} aria-labelledby={`extensions-tab-${tab}`}>
        {tab === 0 && <BrowseTab onInstalled={() => setTab(1)} />}
        {tab === 1 && <InstalledTab />}
        {tab === 2 && <SourcesTab />}
        {tab === 3 && <StandaloneIntegrationsPanel />}
      </div>
    </Stack>
  );
}

/** Replacing a configured origin retires every tab/dialog, including origin A→B→A. */
export function ExtensionStorePage() {
  const { apiUrl } = useActivityClient();
  return <ExtensionStoreContent key={apiUrl} />;
}
