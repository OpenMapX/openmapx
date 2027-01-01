"use client";

import AddIcon from "@mui/icons-material/Add";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutlined";
import MapOutlinedIcon from "@mui/icons-material/MapOutlined";
import Alert from "@mui/material/Alert";
import Autocomplete from "@mui/material/Autocomplete";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import IconButton from "@mui/material/IconButton";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemButton from "@mui/material/ListItemButton";
import ListItemText from "@mui/material/ListItemText";
import Paper from "@mui/material/Paper";
import Slider from "@mui/material/Slider";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import type {
  AutocompleteResult,
  OfflineMapPackageManifest,
  OfflinePackageBbox,
  OfflinePackageCapability,
  OfflinePackageRequest,
} from "@openmapx/core";
import {
  abortable,
  createPlace,
  idsFromPrimaryOrCoords,
  useAutocomplete,
  useDebounce,
  usePlaceDetails,
  useSession,
} from "@openmapx/core";
import type { OfflinePackagePreparation } from "@openmapx/core/data-manager-contracts";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SearchShortfallNote } from "@/components/search/SearchShortfallNote";
import { requestOutcome, useSearchShortfall } from "@/components/search/searchShortfall";
import { SwitchRow } from "@/components/settings/settingsPrimitives";
import Dialog from "@/components/ui/Dialog";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import type { ClientEnv } from "@/integration-api/runtime/env";
import { RADIUS } from "@/integration-api/runtime/theme";
import { haptics } from "@/lib/haptics";
import { loadOpenMapXStyle } from "@/lib/map";
import {
  configureDefaultOfflinePackageResolver,
  createOfflinePackageApi,
  createOfflinePackageStorage,
  deleteOfflineGlyphCacheIfUnused,
  downloadOfflinePackage,
  getDefaultOfflinePackageResolver,
  notifyOfflinePackageChanged,
  OFFLINE_PACKAGE_CHANGED_EVENT,
  type OfflinePackageApi,
  OfflinePackageApiError,
  type OfflinePackageDownloadProgress,
  type OfflinePackageEntry,
  type OfflinePackageRecord,
  validateOfflineStyleAssets,
} from "@/lib/offlineAreas";
import { offlineErrorCode } from "@/lib/offlineAreas/packageDownload";
import { withOfflinePackageLock } from "@/lib/offlineAreas/packageLock";
import { deleteStoredNames, prepareOfflineNames } from "@/lib/offlineSearch";
import { requestPersistentStorage } from "@/lib/persistentStorage";
import { boundaryDisplayBounds } from "@/lib/placeDisplayBounds";
import {
  isRecentMapDataCacheEnabled,
  setRecentMapDataCacheEnabled,
} from "@/lib/recentMapDataCache";
import { formatBytes } from "@/lib/storageFormat";
import { waitMs } from "@/lib/timers";
import { useHydrated } from "@/lib/useHydrated";
import { useNetworkStatus } from "@/lib/useNetworkStatus";
import { AreaPickerMap } from "./AreaPickerMap";
import { OfflineAppStatus } from "./OfflineAppStatus";
import { OfflineMapView } from "./OfflineMapView";
import { OfflinePackageStatus } from "./OfflinePackageStatus";
import { offlineFailureText } from "./offlineFailure";
import { type PickedArea, pickArea } from "./pickedArea";

const MIN_ZOOM_LIMIT = 0;
const MAX_ZOOM_LIMIT = 18;
const DEFAULT_MIN_ZOOM = 10;
const DEFAULT_MAX_ZOOM = 14;
const FALLBACK_REGION_HALF_DEG = 0.15;

async function validateConfiguredOfflineStyleAssets(
  manifest: OfflineMapPackageManifest,
  env: ClientEnv,
  signal: AbortSignal,
): Promise<void> {
  const [light, dark] = await Promise.all([
    loadOpenMapXStyle(env, "light", undefined, signal),
    loadOpenMapXStyle(env, "dark", undefined, signal),
  ]);
  await validateOfflineStyleAssets(manifest, { light, dark }, { apiBaseUrl: env.apiUrl, signal });
}

const PREPARING: OfflinePackageDownloadProgress = {
  packageId: "pending",
  status: "preparing",
  bytesReceived: 0,
  bytesTotal: 0,
  speedBytesPerSecond: 0,
};

export function OfflineSettingsClient() {
  const t = useTranslations("settings");
  const authT = useTranslations("auth");
  const env = useEnv();
  const session = useSession();
  const userId = session.isPending ? undefined : session.data?.user?.id;
  const api = useMemo(() => createOfflinePackageApi(env.apiUrl), [env.apiUrl]);
  const [records, setRecords] = useState<OfflinePackageEntry[]>([]);
  const [capability, setCapability] = useState<OfflinePackageCapability | null>(null);
  const [download, setDownload] = useState<{ owner: string; record?: OfflinePackageRecord } | null>(
    null,
  );
  const [overview, setOverview] = useState(false);
  const [fontCleanupFailed, setFontCleanupFailed] = useState(false);

  const [listError, setListError] = useState<"offlineArchiveLimit" | "offlineListFailed" | null>(
    null,
  );
  const refreshGeneration = useRef(0);
  const reload = useCallback(() => {
    const generation = ++refreshGeneration.current;
    return createOfflinePackageStorage()
      .list()
      .then(
        (items) => {
          if (generation !== refreshGeneration.current) return undefined;
          setListError(null);
          setRecords(items);
          return items;
        },
        (error: unknown) => {
          if (generation !== refreshGeneration.current) return undefined;
          setListError(
            error instanceof Error && "code" in error && error.code === "archive-limit"
              ? "offlineArchiveLimit"
              : "offlineListFailed",
          );
          return undefined;
        },
      );
  }, []);

  const refresh = useCallback(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    refresh();
    window.addEventListener(OFFLINE_PACKAGE_CHANGED_EVENT, refresh);
    void api
      .capability()
      .then((next) => {
        setCapability(next);
        if (next.available) {
          configureDefaultOfflinePackageResolver({
            tileSchema: "openmaptiles",
          });
        }
      })
      .catch(() => {
        setCapability({
          available: false,
          provider: "openmapx",
          reason: "source-unavailable",
        });
      });
    return () => window.removeEventListener(OFFLINE_PACKAGE_CHANGED_EVENT, refresh);
  }, [api, refresh]);

  useEffect(() => {
    if (!session.isPending && download && download.owner !== userId) setDownload(null);
  }, [session.isPending, userId, download]);

  const deletePackage = async (record: OfflinePackageEntry) => {
    const storage = createOfflinePackageStorage();
    await withOfflinePackageLock(record.id, "remove", async () => {
      await deleteStoredNames(record.id);
      let remaining: OfflinePackageEntry[] | undefined;
      try {
        if (record.status === "unsupported" && record.unavailable)
          await storage.delete(record.id, record.unavailable);
        else await storage.delete(record.id);
      } catch (error) {
        // A native delete can finish even if its reply times out.
        remaining = await reload();
        if (!remaining || remaining.some((area) => area.id === record.id)) throw error;
      }

      // The archive is gone even if listing the remaining areas or clearing fonts fails.
      getDefaultOfflinePackageResolver()?.exclude(record.id);
      setRecords((current) => current.filter((area) => area.id !== record.id));
      notifyOfflinePackageChanged(record.id);
      if (record.status !== "unsupported") {
        try {
          remaining ??= await storage.list();
          if (remaining.every((r) => r.status !== "unsupported"))
            await deleteOfflineGlyphCacheIfUnused(record.manifest, remaining);
        } catch {
          setFontCleanupFailed(true);
        }
      }
    });
  };

  return (
    <Stack spacing={3}>
      <Box>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("offlineDescription")}
        </Typography>
      </Box>
      {!capability?.available || env.styleProvider !== "openmapx" ? (
        <Alert severity="info">{t("offlineProviderUnavailable")}</Alert>
      ) : null}
      {!session.isPending && !userId ? (
        <Alert
          severity="info"
          action={
            <Button color="inherit" href="/auth/oidc/sign-in">
              {authT("signIn")}
            </Button>
          }
        >
          {t("offlineSignInToDownload")}
        </Alert>
      ) : null}
      <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 1 }}>
        {userId ? (
          <Button
            variant="contained"
            startIcon={<AddIcon />}
            onClick={() => setDownload({ owner: userId })}
            disabled={!capability?.available || env.styleProvider !== "openmapx"}
          >
            {t("downloadNewArea")}
          </Button>
        ) : null}
        {records.some((record) => record.status === "ready") ? (
          <Button
            variant="outlined"
            startIcon={<MapOutlinedIcon />}
            onClick={() => setOverview(true)}
          >
            {t("overview")}
          </Button>
        ) : null}
      </Stack>
      <RecentDataOfflineToggle />
      {fontCleanupFailed && (
        <Alert
          severity="warning"
          closeText={t("close")}
          onClose={() => setFontCleanupFailed(false)}
        >
          {t("offlineFontCleanupFailed")}
        </Alert>
      )}
      {listError || records.some((r) => r.status === "unsupported" && r.unavailable) ? (
        <Alert severity={listError ? "warning" : "info"}>
          <Stack spacing={0.75} sx={{ alignItems: "flex-start" }}>
            <span>{t(listError ?? "offlineNativeRecovery")}</span>
            <Button size="small" color="inherit" variant="outlined" onClick={refresh}>
              {t("offlineCheckAgain")}
            </Button>
          </Stack>
        </Alert>
      ) : null}
      {!listError && (
        <PackageList
          records={records}
          onOpenIncomplete={(record) => {
            if (userId) setDownload({ owner: userId, record });
          }}
          onDelete={deletePackage}
        />
      )}
      <OfflineAppStatus />
      {download && download.owner === userId ? (
        <DownloadAreaDialog
          key={download.record?.id ?? "new"}
          api={api}
          capability={capability}
          initialRecord={download.record}
          onClose={() => {
            setDownload(null);
            refresh();
          }}
        />
      ) : null}
      {overview ? (
        <Dialog open={overview} onClose={() => setOverview(false)} maxWidth="md" fullWidth>
          <DialogTitle>{t("overviewTitle")}</DialogTitle>
          <DialogContent>
            <OfflineMapView
              packages={records.flatMap((record) => (record.status === "ready" ? [record] : []))}
              height={460}
            />
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setOverview(false)}>{t("close")}</Button>
          </DialogActions>
        </Dialog>
      ) : null}
    </Stack>
  );
}

function RecentDataOfflineToggle() {
  const t = useTranslations("settings");
  const hydrated = useHydrated();
  const [enabledOverride, setEnabled] = useState<boolean | null>(null);
  const enabled = enabledOverride ?? (hydrated ? isRecentMapDataCacheEnabled() : false);
  const [busy, setBusy] = useState(false);
  const handleChange = async (next: boolean) => {
    setEnabled(next);
    setBusy(true);
    try {
      await setRecentMapDataCacheEnabled(next);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Paper variant="outlined" sx={{ borderRadius: RADIUS.card, overflow: "hidden" }}>
      <SwitchRow
        label={t("rememberRecentMapData")}
        description={t("rememberRecentMapDataDescription")}
        checked={enabled}
        disabled={busy}
        onChange={(next) => void handleChange(next)}
      />
    </Paper>
  );
}

function PackageList({
  records,
  onOpenIncomplete,
  onDelete,
}: {
  records: OfflinePackageEntry[];
  onOpenIncomplete: (record: OfflinePackageRecord) => void;
  onDelete: (record: OfflinePackageEntry) => Promise<void>;
}) {
  const t = useTranslations("settings");
  const locale = useLocale();
  const [removal, setRemoval] = useState<{
    record: OfflinePackageEntry;
    status: "confirm" | "busy" | "failed";
  } | null>(null);
  const removing = removal?.record;
  const deleting = removal?.status === "busy";
  const [viewing, setViewing] = useState<OfflinePackageRecord | null>(null);
  if (records.length === 0 && !deleting)
    return (
      <Paper variant="outlined" sx={{ p: 3, textAlign: "center", borderRadius: RADIUS.card }}>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("noAreas")}
        </Typography>
      </Paper>
    );
  return (
    <>
      <Paper variant="outlined" sx={{ borderRadius: RADIUS.card }}>
        <List disablePadding>
          {records.map((record, index) => (
            <ListItem
              key={record.id}
              divider={index < records.length - 1}
              disablePadding
              secondaryAction={
                <IconButton
                  edge="end"
                  aria-label={t("remove")}
                  disabled={deleting}
                  onClick={() => setRemoval({ record, status: "confirm" })}
                  size="small"
                >
                  <DeleteOutlineIcon />
                </IconButton>
              }
            >
              {record.status === "unsupported" ? (
                <ListItemText
                  sx={{ pl: 2, pr: 6, py: 1, overflowWrap: "anywhere" }}
                  primary={
                    record.unavailable
                      ? t("offlineNativeArea", { id: record.id.slice(-12) })
                      : record.name
                  }
                  secondary={
                    <>
                      {t("offlineUnsupported")}
                      {record.unavailable && record.bytesReceived > 0 && (
                        <Typography
                          component="span"
                          variant="caption"
                          sx={{ display: "block", mt: 0.25 }}
                        >
                          {formatBytes(record.bytesReceived, locale)}
                        </Typography>
                      )}
                    </>
                  }
                />
              ) : (
                <ListItemButton
                  onClick={() => {
                    if (record.status === "ready") setViewing(record);
                    else onOpenIncomplete(record);
                  }}
                >
                  <ListItemText
                    primary={record.name}
                    secondary={
                      <Stack spacing={0.25}>
                        <Typography
                          variant="caption"
                          component="span"
                          sx={{ color: "text.secondary" }}
                        >
                          {formatBytes(record.manifest.archive.byteLength, locale)}, z
                          {record.manifest.coverage.minZoom}–{record.manifest.coverage.maxZoom}
                        </Typography>
                        <OfflinePackageStatus record={record} />
                      </Stack>
                    }
                    slotProps={{ secondary: { component: "div" } }}
                  />
                </ListItemButton>
              )}
            </ListItem>
          ))}
        </List>
      </Paper>
      <Dialog open={Boolean(viewing)} onClose={() => setViewing(null)} maxWidth="md" fullWidth>
        <DialogTitle>{viewing?.name}</DialogTitle>
        <DialogContent>
          {viewing ? (
            <Stack spacing={1.5}>
              <OfflineMapView
                packages={viewing.status === "ready" ? [viewing] : []}
                fitTo={viewing.manifest.coverage.bbox}
                height={420}
              />
              <Typography variant="caption" sx={{ color: "text.secondary" }}>
                {formatBytes(viewing.manifest.archive.byteLength, locale)}, z
                {viewing.manifest.coverage.minZoom}–{viewing.manifest.coverage.maxZoom}
              </Typography>
            </Stack>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setViewing(null)}>{t("close")}</Button>
        </DialogActions>
      </Dialog>
      <Dialog open={Boolean(removing)} busy={deleting} onClose={() => setRemoval(null)}>
        <DialogTitle>{t("removeArea")}</DialogTitle>
        <DialogContent>
          {removal?.status === "failed" && (
            <Alert severity="error">{t("offlineDeleteFailed")}</Alert>
          )}
          <Typography variant="body2">
            {removing?.status === "unsupported"
              ? removing.unavailable
                ? t("removeAreaDescription", {
                    name: t("offlineNativeArea", { id: removing.id.slice(-12) }),
                    size: formatBytes(removing.bytesReceived, locale),
                  })
                : removing.name
              : t("removeAreaDescription", {
                  name: removing?.name ?? "",
                  size: formatBytes(removing?.manifest.archive.byteLength ?? 0, locale),
                })}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button disabled={deleting} onClick={() => setRemoval(null)}>
            {t("cancel")}
          </Button>
          <Button
            color="error"
            disabled={deleting}
            onClick={async () => {
              if (!removing || deleting) return;
              const pending = { record: removing, status: "busy" } as const;
              setRemoval(pending);
              try {
                await onDelete(removing);
                setRemoval((current) => (current === pending ? null : current));
              } catch {
                setRemoval((current) =>
                  current === pending ? { record: removing, status: "failed" } : current,
                );
              }
            }}
          >
            {t("remove")}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

interface DownloadAreaDialogProps {
  api: OfflinePackageApi;
  capability: OfflinePackageCapability | null;
  initialRecord?: OfflinePackageRecord;
  onClose: () => void;
}

interface SubmittedDownload {
  name: string;
  bbox: OfflinePackageBbox;
  minZoom: number;
  maxZoom: number;
}

function submittedDownloadFromRecord(record: OfflinePackageRecord): SubmittedDownload {
  return {
    name: record.name,
    bbox: record.manifest.coverage.bbox,
    minZoom: record.manifest.coverage.minZoom,
    maxZoom: record.manifest.coverage.maxZoom,
  };
}

function progressFromIncompleteRecord(
  record: OfflinePackageRecord,
): OfflinePackageDownloadProgress {
  const error = record.lastError;
  return {
    packageId: record.id,
    status: record.status === "error" ? "error" : "paused",
    bytesReceived: record.bytesReceived,
    bytesTotal: record.bytesTotal,
    speedBytesPerSecond: 0,
    ...(error ? { error } : {}),
  };
}

function DownloadAreaDialog({ api, capability, initialRecord, onClose }: DownloadAreaDialogProps) {
  const t = useTranslations("settings");
  const env = useEnv();
  const [name, setName] = useState(initialRecord?.name ?? "");
  const [picked, setPicked] = useState<PickedArea | null>(null);
  const [zoomRange, setZoomRange] = useState<[number, number]>([
    initialRecord?.manifest.coverage.minZoom ?? DEFAULT_MIN_ZOOM,
    initialRecord?.manifest.coverage.maxZoom ?? DEFAULT_MAX_ZOOM,
  ]);
  const [progress, setProgress] = useState<OfflinePackageDownloadProgress | null>(() =>
    initialRecord ? progressFromIncompleteRecord(initialRecord) : null,
  );
  const [submitted, setSubmitted] = useState<SubmittedDownload | null>(() =>
    initialRecord ? submittedDownloadFromRecord(initialRecord) : null,
  );
  const [failure, setFailure] = useState<string | null>(initialRecord?.lastError?.code ?? null);
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  // A submission uses account quota. Pause stops waiting for it, closing the dialog cancels it.
  const preparation = useRef<{
    controller: AbortController;
    response: Promise<OfflinePackagePreparation>;
  } | null>(null);
  const manifestRef = useRef(initialRecord?.manifest);
  /** The partial package to delete once its replacement is ready, also after a pause. */
  const replacedIdRef = useRef<string | null>(null);
  const locale = useLocale();
  const network = useNetworkStatus();
  const [meteredConfirmed, setMeteredConfirmed] = useState(false);
  const [recentDataOptIn, setRecentDataOptIn] = useState(false);
  const [recentDataOptInVisible, setRecentDataOptInVisible] = useState(false);
  const [searchInput, setSearchInput] = useState("");
  const [selectedRegion, setSelectedRegion] = useState<AutocompleteResult | null>(null);
  const debouncedSearch = useDebounce(searchInput, 250);
  const regionSearch = useAutocomplete(debouncedSearch, locale);
  const regionOptions = useMemo(
    () => (regionSearch.data ?? []).filter((result) => result.type === "region"),
    [regionSearch.data],
  );
  const regionSearchSettled =
    debouncedSearch === searchInput && !regionSearch.isFetching && !regionSearch.isPlaceholderData;
  const regionShortfall = useSearchShortfall(
    searchInput,
    regionSearchSettled ? requestOutcome(regionSearch, regionOptions.length > 0) : undefined,
  );
  let noRegion: ReactNode = t(searchInput.trim().length < 2 ? "searchAreaHint" : "noResults");
  if (regionShortfall === "failed")
    noRegion = (
      <SearchShortfallNote
        kind={regionShortfall}
        pending={!regionSearchSettled}
        retry={() => void regionSearch.refetch()}
      />
    );
  const regionPlace = useMemo(
    () =>
      selectedRegion?.coordinates
        ? createPlace({
            ...idsFromPrimaryOrCoords(selectedRegion.id, selectedRegion.coordinates),
            name: selectedRegion.label,
            address: selectedRegion.sublabel ?? selectedRegion.label,
            coordinates: selectedRegion.coordinates,
            category: "region",
          })
        : null,
    [selectedRegion],
  );
  const placeDetailsId =
    regionPlace && regionPlace.primaryScheme !== "coordinate" ? regionPlace.id : null;
  const { data: regionDetails } = usePlaceDetails(
    placeDetailsId,
    regionPlace?.coordinates,
    regionPlace?.name,
    locale,
    Boolean(regionPlace?.address),
  );
  const regionBoundary = regionDetails?.boundary ?? null;
  const fitBbox = useMemo<OfflinePackageBbox | null>(() => {
    const box = boundaryDisplayBounds(regionBoundary, regionDetails?.boundingBox);
    if (box) {
      const [west, south, east, north] = box;
      return { west, south, east, north };
    }
    if (selectedRegion?.coordinates) {
      const [longitude, latitude] = selectedRegion.coordinates;
      return {
        west: longitude - FALLBACK_REGION_HALF_DEG,
        south: latitude - FALLBACK_REGION_HALF_DEG,
        east: longitude + FALLBACK_REGION_HALF_DEG,
        north: latitude + FALLBACK_REGION_HALF_DEG,
      };
    }
    return null;
  }, [regionDetails?.boundingBox, regionBoundary, selectedRegion]);
  const maxZoomLimit = Math.min(MAX_ZOOM_LIMIT, capability?.sourceMaxZoom ?? MAX_ZOOM_LIMIT);

  useEffect(() => {
    setRecentDataOptInVisible(!isRecentMapDataCacheEnabled());
    setZoomRange((current) => [
      Math.min(current[0], maxZoomLimit),
      Math.min(current[1], maxZoomLimit),
    ]);
  }, [maxZoomLimit]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      abortRef.current = null;
      preparation.current?.controller.abort();
    },
    [],
  );

  const downloadManifest = async (
    manifest: OfflineMapPackageManifest,
    downloadName: string,
    signal: AbortSignal,
  ): Promise<OfflinePackageRecord> =>
    await downloadOfflinePackage(api, createOfflinePackageStorage(), manifest, {
      name: downloadName,
      signal,
      onProgress: setProgress,
      validateStyles: () => validateConfiguredOfflineStyleAssets(manifest, env, signal),
    });

  const prepareAndDownload = async (
    submission: SubmittedDownload,
    signal: AbortSignal,
  ): Promise<OfflinePackageRecord> => {
    setProgress(PREPARING);
    if (!preparation.current) {
      await requestPersistentStorage();
      signal.throwIfAborted();
      if (recentDataOptInVisible && recentDataOptIn) await setRecentMapDataCacheEnabled(true);
      const request: OfflinePackageRequest = {
        bbox: submission.bbox,
        minZoom: submission.minZoom,
        maxZoom: submission.maxZoom,
        provider: "openmapx",
      };
      signal.throwIfAborted();
      const controller = new AbortController();
      preparation.current = { controller, response: api.prepare(request, controller.signal) };
    }
    let job: OfflinePackagePreparation;
    try {
      job = await abortable(preparation.current.response, signal);
    } catch (reason) {
      // Show a failure received during a pause before submitting again.
      if (!signal.aborted) preparation.current = null;
      throw reason;
    }
    let delay = 500;
    while (job.status === "preparing") {
      signal.throwIfAborted();
      try {
        job = await api.getJob(job.jobId, signal);
      } catch (reason) {
        // A missing job needs a fresh submission. A failed connection can retry the same job.
        if (reason instanceof OfflinePackageApiError && reason.status === 404)
          preparation.current = null;
        throw reason;
      }
      if (job.status === "preparing") {
        await waitMs(delay, signal);
        delay = Math.min(5_000, Math.round(delay * 1.5));
      }
    }
    if (job.status !== "ready-to-download") {
      preparation.current = null;
      throw new OfflinePackageApiError(job.errorCode, 200, job.errorMessage);
    }
    const manifest = job.manifest;
    signal.throwIfAborted();
    // Free the bytes of the part that can never be completed before asking for new space.
    const replacedId = replacedIdRef.current;
    if (replacedId && replacedId !== manifest.packageId) {
      const storage = createOfflinePackageStorage();
      await withOfflinePackageLock(replacedId, "remove", async () => {
        const previous = await storage.get(replacedId);
        signal.throwIfAborted();
        if (previous && previous.status !== "ready") await storage.delete(replacedId);
      });
      notifyOfflinePackageChanged(replacedId);
    }
    replacedIdRef.current = null;
    preparation.current = null;
    manifestRef.current = manifest;
    return await downloadManifest(manifest, submission.name, signal);
  };

  const runTransfer = async (operation: (signal: AbortSignal) => Promise<OfflinePackageRecord>) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const result = await operation(controller.signal);
      // The completed map belongs to the device even if its dialog has gone away.
      if (result.status === "ready") void prepareOfflineNames();
      if (abortRef.current !== controller) return;
      if (result.status === "paused") {
        setProgress({
          packageId: result.id,
          status: "paused",
          bytesReceived: result.bytesReceived,
          bytesTotal: result.bytesTotal,
          speedBytesPerSecond: 0,
        });
        return;
      }
      if (result.status !== "ready") throw new Error("offline package is not ready");
      haptics.success();
      onClose();
    } catch (reason) {
      if (
        controller.signal.aborted &&
        reason instanceof DOMException &&
        reason.name === "AbortError"
      ) {
        setProgress((current) => ({
          packageId: current?.packageId ?? "pending",
          status: "paused",
          bytesReceived: current?.bytesReceived ?? 0,
          bytesTotal: current?.bytesTotal ?? 0,
          speedBytesPerSecond: 0,
        }));
      } else {
        const message = reason instanceof Error ? reason.message : String(reason);
        const code = offlineErrorCode(reason);
        setFailure(code);
        setProgress((current) => ({
          packageId: current?.packageId ?? "pending",
          status: "error",
          bytesReceived: current?.bytesReceived ?? 0,
          bytesTotal: current?.bytesTotal ?? 0,
          speedBytesPerSecond: 0,
          error: { code, message },
        }));
      }
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  };

  const start = async () => {
    if (!picked?.bbox || picked.tooLarge || !capability?.available || busy) return;
    const submission: SubmittedDownload = {
      name: name.trim() || t("offlineDefaultName"),
      bbox: picked.bbox,
      minZoom: zoomRange[0],
      maxZoom: zoomRange[1],
    };
    setSubmitted(submission);
    await runTransfer(async (signal) => await prepareAndDownload(submission, signal));
  };

  const resume = async () => {
    if (!submitted || busy) return;
    await runTransfer(async (signal) => {
      // The archive can be paused before the first progress event, even before storage opens.
      try {
        const manifest = manifestRef.current;
        if (!manifest) return await prepareAndDownload(submitted, signal);
        setProgress({
          packageId: manifest.packageId,
          status: "downloading",
          bytesReceived: progress?.bytesReceived ?? 0,
          bytesTotal: progress?.bytesTotal ?? 0,
          speedBytesPerSecond: 0,
        });
        return await downloadManifest(manifest, submitted.name, signal);
      } catch (reason) {
        // Even a manifest received during a pause can have expired by Resume.
        // Retry only a missing archive, never a failed preparation or job.
        const manifest = manifestRef.current;
        if (!manifest || !(reason instanceof OfflinePackageApiError && reason.status === 404))
          throw reason;
        signal.throwIfAborted();
        replacedIdRef.current = manifest.packageId;
        manifestRef.current = undefined;
        return await prepareAndDownload(submitted, signal);
      }
    });
  };

  const close = () => {
    if (busy) abortRef.current?.abort();
    else onClose();
  };

  return (
    <Dialog open onClose={close} maxWidth="md" fullWidth>
      <DialogTitle>{t("downloadNewArea")}</DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          {failure ? <Alert severity="error">{offlineFailureText(failure, t)}</Alert> : null}
          {submitted ? (
            <>
              <Paper variant="outlined" sx={{ p: 2, borderRadius: RADIUS.card }}>
                <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
                  {submitted.name}
                </Typography>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {t("downloadZoomRange", {
                    min: submitted.minZoom,
                    max: submitted.maxZoom,
                  })}
                </Typography>
              </Paper>
              {progress ? <OfflinePackageStatus progress={progress} /> : null}
            </>
          ) : (
            <>
              <TextField
                label={t("areaName")}
                placeholder={t("areaNamePlaceholder")}
                value={name}
                onChange={(event) => setName(event.target.value)}
                fullWidth
              />
              <Autocomplete
                options={regionOptions}
                loading={!regionSearchSettled && !regionShortfall}
                noOptionsText={noRegion}
                value={selectedRegion}
                onChange={(_event, option) => {
                  setSelectedRegion(option);
                  if (option) {
                    setSearchInput(option.label);
                    if (!name.trim()) setName(option.label.split(",")[0]?.trim() ?? "");
                  }
                }}
                inputValue={searchInput}
                onInputChange={(_event, value) => setSearchInput(value)}
                getOptionLabel={(option) => option.label}
                renderInput={(params) => (
                  <TextField
                    {...params}
                    label={t("searchArea")}
                    placeholder={t("searchAreaPlaceholder")}
                    helperText={t("searchAreaDescription")}
                  />
                )}
              />
              <AreaPickerMap
                coverage={capability?.sourceBounds}
                onChange={(view) => setPicked(pickArea(view, capability?.sourceBounds))}
                fitBbox={fitBbox}
                boundary={regionBoundary}
              />
              <Typography variant="body2" sx={{ color: "text.secondary" }}>
                {t("moveToSelect")}
              </Typography>
              {picked && (!picked.bbox || picked.tooLarge || picked.partial) ? (
                <Alert severity={picked.bbox && !picked.tooLarge ? "info" : "warning"}>
                  {picked.bbox
                    ? picked.tooLarge
                      ? t("offlineAreaTooLarge")
                      : t("offlineAreaPartial")
                    : t("offlineAreaNotCovered")}
                </Alert>
              ) : null}
              <Typography variant="body2">
                {t("minZoom")}: {zoomRange[0]}, {t("maxZoom")}: {zoomRange[1]}
                {capability?.sourceMaxZoom !== undefined
                  ? ` (${t("sourceMaxZoom")}: ${capability.sourceMaxZoom})`
                  : ""}
              </Typography>
              <Slider
                value={zoomRange}
                min={MIN_ZOOM_LIMIT}
                max={maxZoomLimit}
                step={1}
                onChange={(_event, value) => {
                  const [from, to] = Array.isArray(value) ? value : [];
                  if (from !== undefined && to !== undefined) setZoomRange([from, to]);
                }}
                valueLabelDisplay="auto"
                getAriaLabel={(index) => t(index === 0 ? "minZoom" : "maxZoom")}
                disableSwap
              />
              {!network.online ? (
                <Alert severity="warning">{t("offlineNetworkRequired")}</Alert>
              ) : null}
              {recentDataOptInVisible ? (
                <SwitchRow
                  label={t("rememberRecentMapData")}
                  description={t("rememberRecentMapDataDescription")}
                  checked={recentDataOptIn}
                  onChange={setRecentDataOptIn}
                />
              ) : null}
              {!meteredConfirmed && network.metered ? (
                <Alert
                  severity="warning"
                  action={
                    <Button color="inherit" size="small" onClick={() => setMeteredConfirmed(true)}>
                      {t("meteredConfirm")}
                    </Button>
                  }
                >
                  {t("meteredWarning", {
                    size: t("offlineMeasuredAfterPreparation"),
                  })}
                </Alert>
              ) : null}
            </>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        {submitted ? (
          busy ? (
            <Button onClick={close}>{t("pause")}</Button>
          ) : (
            <>
              <Button onClick={close}>{t("close")}</Button>
              <Button
                variant="contained"
                onClick={() => void resume()}
                disabled={!capability?.available || !network.online}
              >
                {t("resume")}
              </Button>
            </>
          )
        ) : (
          <>
            <Button onClick={close}>{t("cancel")}</Button>
            <Button
              variant="contained"
              onClick={() => void start()}
              disabled={
                !picked?.bbox ||
                picked.tooLarge ||
                !capability?.available ||
                !network.online ||
                (network.metered && !meteredConfirmed)
              }
            >
              {t("startDownload")}
            </Button>
          </>
        )}
      </DialogActions>
    </Dialog>
  );
}
