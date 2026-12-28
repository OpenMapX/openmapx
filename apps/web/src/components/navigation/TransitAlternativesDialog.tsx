"use client";
import ArrowForwardIcon from "@mui/icons-material/ArrowForward";
import RefreshIcon from "@mui/icons-material/Refresh";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Typography from "@mui/material/Typography";
import {
  apiClient,
  fetchTransitPlan,
  formatDuration,
  formatOverviewDistance,
  haversineDistance,
  onwardAccessModes,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { skippedRideStop, transitAlternativeOrigin } from "@openmapx/core/navigation";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { TransitLegChain } from "@/components/panels/directions/TransitLegChain";
import { PlatformBadge } from "@/components/panels/transit/PlatformBadge";
import Dialog from "@/components/ui/Dialog";
import { RADIUS } from "@/integration-api/runtime/theme";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import {
  mobileFullScreenDialogPaperSx,
  useFullScreenOnMobile,
} from "@/integration-api/runtime/useFullScreenOnMobile";
import { useMobileRuntimeContext } from "@/lib/mobile/MobileRuntimeProvider";
import { hasRide, prepareTransitStart } from "@/lib/navigation/trip/transitCapture";
import type { FollowedPlan } from "@/lib/navigation/trip/tripCommands";
import { transitClockText } from "@/lib/transitTime";

/** Tells the trip and the journey it follows apart from any other. */
function identity(s: FollowedPlan = useNavigationStore.getState()) {
  return `${s.tripSessionId}:${s.tripPlanId}`;
}

function originFor({
  itinerary,
  transitProgress,
  transitCaptures,
}: ReturnType<typeof useNavigationStore.getState>) {
  return (
    itinerary && transitAlternativeOrigin(transitProgress, itinerary, Date.now(), transitCaptures)
  );
}

/** Querying never mutates the followed journey. Only explicit, guarded adoption can do so. */
export function TransitAlternativesDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const fullScreen = useFullScreenOnMobile();
  const t = useTranslations("navigation");
  const td = useTranslations("directions");
  const locale = useLocale();
  const units = useSettingsStore((s) => s.units);
  const fmt = useDateTimeFormat();
  const { commands } = useMobileRuntimeContext();
  const trip = useNavigationStore(identity);
  // A refresh can invalidate the preview without changing the followed plan's identity.
  const skippedStop = useNavigationStore(({ itinerary, transitProgress, transitCaptures }) =>
    open && itinerary && transitProgress?.phase === "riding"
      ? (skippedRideStop(itinerary, transitProgress.currentLegIndex, transitCaptures, "riding")
          ?.stop ?? null)
      : null,
  );
  const [connections, setConnections] = useState<TripItinerary[]>([]);
  const results = skippedStop === null ? connections : [];
  const [loading, setLoading] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const flight = useRef<{
    controller: AbortController;
    /** The trip that these connections would take the place of. */
    trip: FollowedPlan;
    origin: [number, number];
    preview: boolean;
  } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: journey identity and retry nonce invalidate in-flight queries.
  useEffect(() => {
    if (!open) return;
    const store = useNavigationStore.getState();
    if (!store.itinerary) return;
    const from = originFor(store);
    setConnections([]);
    setError(null);
    setPreview(from?.preview ? (from.name ?? "") : null);
    if (!from) {
      if (skippedStop === null) setError("transitAlternativesNeedLocation");
      setLoading(false);
      return;
    }
    const destination = store.journey?.waypoints.at(-1) ?? store.itinerary.legs.at(-1)?.to;
    if (!destination) return;
    const options = store.transitReplanOptions;
    const leg = store.itinerary.legs[store.transitProgress?.currentLegIndex ?? 0];
    const inVehicle = leg?.mode === "driving" || leg?.mode === "cycling";
    const run = {
      controller: new AbortController(),
      trip: store,
      origin: from.origin,
      preview: from.preview,
    };
    flight.current = run;
    setLoading(true);
    void fetchTransitPlan(
      {
        ...options,
        ...(options && !inVehicle ? onwardAccessModes(options) : {}),
        origin: from.origin,
        destination: [destination.lng, destination.lat],
        time: from.time,
        lang: locale,
      },
      apiClient,
      { signal: run.controller.signal, timeoutMs: 20000 },
    )
      .then((env) => {
        if (!run.controller.signal.aborted && identity() === identity(run.trip))
          setConnections((env.data?.itineraries ?? []).filter(hasRide).slice(0, 5));
      })
      .catch(() => {
        if (!run.controller.signal.aborted) setError("transitAlternativesFailed");
      })
      .finally(() => {
        if (flight.current === run) setLoading(false);
      });
    return () => {
      run.controller.abort();
      if (flight.current === run) flight.current = null;
    };
  }, [open, trip, nonce, locale, skippedStop]);
  const adopt = async (next: TripItinerary) => {
    const run = flight.current;
    const store = useNavigationStore.getState();
    const current = originFor(store);
    if (
      !run ||
      run.controller.signal.aborted ||
      identity() !== identity(run.trip) ||
      !current ||
      current.preview ||
      run.preview ||
      haversineDistance(run.origin, current.origin) > 150
    ) {
      setError("transitAlternativesRefresh");
      return;
    }
    setAdopting(true);
    setError(null);
    try {
      const built = await prepareTransitStart({
        journey: store.journey ?? undefined,
        itinerary: next,
        client: apiClient,
        replanOptions: store.transitReplanOptions as never,
        locale: locale === "de" ? "de" : "en",
        units: useSettingsStore.getState().units,
        capturedAtMs: Date.now(),
        signal: run.controller.signal,
      });
      if (!built.ok) throw Error("capture");
      if (run.controller.signal.aborted || identity() !== identity(run.trip)) return;
      const latest = useNavigationStore.getState();
      const latestOrigin = originFor(latest);
      if (
        !latestOrigin ||
        latestOrigin.preview ||
        haversineDistance(run.origin, latestOrigin.origin) > 150
      )
        throw Error("position-changed");
      if (latest.transitProgress?.phase === "riding" || latest.status !== "navigating")
        throw Error("changed");
      if (!commands) throw Error("unavailable");
      await commands.replace(built.startPackage, run.trip, () => !run.controller.signal.aborted);
      onClose();
    } catch {
      if (!run.controller.signal.aborted) setError("transitAlternativesFailed");
    } finally {
      setAdopting(false);
    }
  };
  return (
    <Dialog
      fullScreen={fullScreen}
      slotProps={{ paper: { sx: mobileFullScreenDialogPaperSx } }}
      open={open}
      onClose={onClose}
      busy={adopting}
      fullWidth
      maxWidth="sm"
    >
      <DialogTitle>{t("findTransitAlternatives")}</DialogTitle>
      <DialogContent dividers sx={{ bgcolor: "background.default" }}>
        {skippedStop !== null ? (
          <Alert severity="warning">{t("transitAlternativesSkipped", { stop: skippedStop })}</Alert>
        ) : (
          <Typography variant="body2" sx={{ mb: 2 }}>
            {t("transitAlternativesKeepJourney")}
          </Typography>
        )}
        {preview !== null && skippedStop === null && (
          <Alert severity="info" sx={{ mb: 2 }}>
            {t("transitAlternativesPreview", { stop: preview })}
          </Alert>
        )}
        {error && skippedStop === null && (
          <Alert severity="warning" sx={{ mb: 2 }}>
            {t(error)}
          </Alert>
        )}
        {loading && skippedStop === null ? (
          <Box sx={{ display: "flex", justifyContent: "center", p: 3 }}>
            <CircularProgress aria-label={t("findingTransitAlternatives")} />
          </Box>
        ) : results.length === 0 && !error && skippedStop === null ? (
          <Typography>{t("transitAlternativesEmpty")}</Typography>
        ) : null}
        {results.map((trip, index) => {
          const boarding = trip.legs.find((leg) => leg.route);
          return (
            <Box
              key={trip.id ?? `${index}`}
              sx={{
                border: 1,
                borderColor: "divider",
                bgcolor: "background.paper",
                borderRadius: RADIUS.card,
                p: 2,
                mb: 1.5,
                "&:last-child": { mb: 0 },
              }}
            >
              <Box
                sx={{
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 2,
                  alignItems: "baseline",
                  flexWrap: "wrap",
                }}
              >
                <Typography
                  variant="body1"
                  sx={{ fontWeight: 600, fontVariantNumeric: "tabular-nums" }}
                >
                  {transitClockText(fmt.time, trip.startTime, trip.legs[0]?.from)} –{" "}
                  {transitClockText(fmt.time, trip.endTime, trip.legs.at(-1)?.to)}
                </Typography>
                <Typography variant="body1" sx={{ fontWeight: 700 }}>
                  {formatDuration(trip.duration, locale)}
                </Typography>
              </Box>
              <Box
                sx={{ display: "flex", alignItems: "center", gap: 0.75, flexWrap: "wrap", mt: 1 }}
              >
                <TransitLegChain legs={trip.legs} />
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                  {t("alternativeTransfers", { count: trip.transfers })}
                  {trip.walkDistance > 0 &&
                    `, ${td("walkDistance", {
                      distance: formatOverviewDistance(trip.walkDistance, units, locale),
                    })}`}
                </Typography>
              </Box>
              {boarding && (
                <Box
                  sx={{ display: "flex", alignItems: "center", gap: 0.75, flexWrap: "wrap", mt: 1 }}
                >
                  <Typography variant="body2" sx={{ color: "text.secondary" }}>
                    {boarding.from.name}
                  </Typography>
                  {boarding.from.platformCode && (
                    <PlatformBadge
                      code={boarding.from.platformCode}
                      scheduledCode={boarding.from.scheduledPlatformCode}
                    />
                  )}
                  {boarding.headsign && (
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>
                      {t("towards", { headsign: boarding.headsign })}
                    </Typography>
                  )}
                </Box>
              )}
              <Button
                disabled={adopting || preview !== null}
                onClick={() => void adopt(trip)}
                variant="outlined"
                fullWidth
                endIcon={<ArrowForwardIcon />}
                sx={{ mt: 1.5, minHeight: 44 }}
              >
                {t("useTransitJourney")}
              </Button>
            </Box>
          );
        })}
      </DialogContent>
      <DialogActions>
        {skippedStop === null && (
          <Button
            startIcon={<RefreshIcon />}
            disabled={loading || adopting}
            onClick={() => setNonce((n) => n + 1)}
          >
            {t("refreshTransitAlternatives")}
          </Button>
        )}
        <Button disabled={adopting} onClick={onClose}>
          {t("closeTransitAlternatives")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
