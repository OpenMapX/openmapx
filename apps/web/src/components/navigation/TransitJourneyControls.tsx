"use client";
import AltRouteIcon from "@mui/icons-material/AltRoute";
import DirectionsTransitIcon from "@mui/icons-material/DirectionsTransit";
import DirectionsWalkIcon from "@mui/icons-material/DirectionsWalk";
import GpsNotFixedIcon from "@mui/icons-material/GpsNotFixed";
import UndoIcon from "@mui/icons-material/Undo";
import UpdateDisabledIcon from "@mui/icons-material/UpdateDisabled";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import { haversineDistance, useNavigationStore } from "@openmapx/core";
import { continuingRideFor, selectLegPlatform, skippedRideStop } from "@openmapx/core/navigation";
import { contributorsForRecordFields } from "@openmapx/mobility-core/contributors";
import { useTranslations } from "next-intl";
import { useState } from "react";
import {
  canConfirmContinuation,
  continuationLabels,
} from "@/components/panels/directions/transitSummary";
import { DepartureTime } from "@/components/panels/transit/DepartureTime";
import { PlatformBadge } from "@/components/panels/transit/PlatformBadge";
import { RouteBadge } from "@/components/panels/transit/RouteBadge";
import { useMapAttributions } from "@/integration-api/overlay/useMapAttributions";
import { useMobileRuntime } from "@/lib/mobile/useMobileRuntime";
import { useLocationAccessStore } from "@/lib/navigation/locationAccessStore";
import { capturedPrediction } from "@/lib/navigation/trip/transitPrediction";
import { useTransitRiderAction } from "@/lib/navigation/trip/useTransitRiderAction";
import { legTransitTime, transitDelayMinutes } from "@/lib/transitTime";
import { useNow } from "@/lib/useNow";
export function TransitJourneyControls({
  onAlternatives,
  walkRepair,
}: {
  onAlternatives: () => void;
  walkRepair?: "idle" | "repairing" | "unavailable" | "accessibility";
}) {
  const t = useTranslations("navigation");
  const now = useNow(5000);
  const liveUnavailable = useNavigationStore((s) => s.liveDataUnavailable);
  // The vehicle may be followed again while the itinerary cannot be refreshed any more.
  const itineraryLive = useNavigationStore((s) => s.itineraryLive);
  const itinerary = useNavigationStore((s) => s.itinerary);
  const captures = useNavigationStore((s) => s.transitCaptures);
  const p = useNavigationStore((s) => s.transitProgress);
  const denied = useLocationAccessStore((s) => s.denied);
  const act = useTransitRiderAction();
  const runtime = useMobileRuntime();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const current = p?.currentLegIndex ?? 0;
  const leg = itinerary?.legs[current];
  const riding = p?.phase === "riding";
  const arrived = p?.arrived;
  const rideIndex = leg?.tripId || leg?.route ? current : current + 1;
  const ride = itinerary?.legs[rideIndex];
  const canBoard =
    !!ride &&
    (!!ride.tripId || !!ride.route) &&
    !ride.cancelled &&
    !arrived &&
    p?.phase !== "transferring";
  const supported = !runtime.isInstalledShell || runtime.capabilities?.transitActions;
  const run = async (type: "board" | "alight" | "continue" | "undo") => {
    setPending(true);
    setFailed(false);
    try {
      await act({
        type,
        legIndex:
          type === "undo" ? (p?.lastActionLegIndex ?? current) : riding ? current : rideIndex,
      });
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  };
  const boarding =
    ride && itinerary
      ? selectLegPlatform(itinerary, ride, rideIndex, captures, "departure")
      : undefined;
  const skipped =
    itinerary && (riding || canBoard)
      ? skippedRideStop(itinerary, rideIndex, captures, riding ? "riding" : "waiting-to-board")
      : null;
  const showDeparture = !riding && canBoard && !skipped;
  const prediction =
    showDeparture && itinerary
      ? capturedPrediction(itinerary, captures, rideIndex, "departure")
      : null;
  // A boarding time or skip warning stays visible even when the timeline is unmounted.
  useMapAttributions(
    "nav-boarding",
    prediction
      ? contributorsForRecordFields(prediction.stop, prediction.fields)
      : (skipped?.contributors ?? []),
  );
  if (!itinerary) return null;
  const departureTime = prediction?.time ?? (ride ? legTransitTime(ride) : {});
  const timeChanged = (transitDelayMinutes(departureTime) ?? 0) !== 0;
  const departure = Date.parse(departureTime.expectedAt ?? departureTime.scheduledAt ?? "");
  const departurePassed = showDeparture && Number.isFinite(departure) && now > departure + 120000;
  const uncertain = p?.confidence === "uncertain" || p?.confidence === "stale";
  const boardedNudge =
    showDeparture &&
    rideIndex === p?.currentLegIndex &&
    p?.phase === "waiting-to-board" &&
    p?.position &&
    p.deviationMeters < 75 &&
    haversineDistance(p.position, [ride.from.lng, ride.from.lat]) > 150;
  const continuing = riding ? continuingRideFor(itinerary.legs, current) : null;
  const nearStop =
    riding && leg && p?.position && haversineDistance(p.position, [leg.to.lng, leg.to.lat]) < 75;
  const alightNudge = nearStop && !continuing && !skipped;
  const undoAvailable = p?.canUndo && (!p.lastActionAtMs || now - p.lastActionAtMs <= 120000);
  const walking = leg?.mode === "walking";
  const recovering = !riding && (skipped || !!ride?.cancelled || !!p?.offPlan);
  if (arrived && !undoAvailable) return null;
  const showContinuation =
    continuing &&
    p &&
    canConfirmContinuation(continuing, p, { itinerary, captures, now, nearStop: !!nearStop });
  return (
    <Box
      component="section"
      aria-label={t("selectedConnection")}
      aria-busy={pending}
      sx={{ px: 2, pt: 1.5, pb: 1.5, display: "flex", flexDirection: "column", gap: 1.25 }}
    >
      {skipped && rideIndex !== current && (
        <Alert severity="warning" sx={{ py: 0 }}>
          {t("rideStopSkipped", {
            line: skipped.line || t("thisService"),
            stop: skipped.stop,
          })}
        </Alert>
      )}
      {showDeparture && (
        <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1.5 }}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant="subtitle2" sx={{ fontWeight: 600, lineHeight: 1.4 }}>
              {ride.from.name}
            </Typography>
            {walking && (
              <Box
                sx={{ display: "flex", alignItems: "center", gap: 0.75, flexWrap: "wrap", mt: 0.5 }}
              >
                <RouteBadge
                  shortName={ride.route?.shortName ?? ""}
                  mode={ride.mode}
                  color={ride.route?.color}
                  textColor={ride.route?.textColor}
                />
                <Typography variant="body2" sx={{ minWidth: 0, overflowWrap: "anywhere" }}>
                  {ride.headsign ?? ride.to.name}
                </Typography>
                {boarding?.code && (
                  <PlatformBadge
                    code={boarding.code}
                    scheduledCode={boarding.scheduledCode}
                    changed={boarding.changed}
                  />
                )}
              </Box>
            )}
          </Box>
          <Box sx={{ textAlign: "right", flexShrink: 0, maxWidth: 120 }}>
            {Number.isFinite(departure) ? (
              <DepartureTime
                {...departureTime}
                location={ride?.from}
                variant="subtitle1"
                fontWeight={700}
              />
            ) : (
              <Typography variant="subtitle1">{t("timeUnknown")}</Typography>
            )}
            <Typography
              variant="caption"
              sx={{ color: "text.secondary", display: "block", lineHeight: 1.4 }}
            >
              {t(
                !liveUnavailable && (prediction || (ride.realtime && itineraryLive))
                  ? "departureLive"
                  : !prediction && !ride.realtime && !timeChanged
                    ? "departureScheduled"
                    : "departureLastKnown",
              )}
            </Typography>
          </Box>
        </Box>
      )}
      {walkRepair && walkRepair !== "idle" && (
        <Typography variant="caption" sx={{ color: "text.secondary" }} role="status">
          {t(`transitWalkRepair.${walkRepair}`)}
        </Typography>
      )}
      {departurePassed && (
        <Typography variant="body2" sx={{ color: "warning.main" }} role="status">
          {t("departurePassed")}
        </Typography>
      )}
      {boardedNudge && (
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          {t("boardPrompt")}
        </Typography>
      )}
      {alightNudge && (
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          {t("alightPrompt")}
        </Typography>
      )}
      {(denied || uncertain) && (
        <Box
          sx={{ display: "flex", gap: 0.75, alignItems: "flex-start", color: "text.secondary" }}
          role="status"
        >
          <GpsNotFixedIcon fontSize="small" sx={{ flexShrink: 0, mt: 0.15 }} />
          <Typography variant="caption">
            {t(
              denied
                ? "locationDenied"
                : p?.confidence === "stale"
                  ? "transitGpsStale"
                  : walking
                    ? "transitWalkPositionUncertain"
                    : "transitProgressUncertain",
            )}
          </Typography>
        </Box>
      )}
      {p?.offPlan && (
        <Alert severity="warning" sx={{ py: 0 }}>
          {t("alightedElsewhere")}
        </Alert>
      )}
      {!supported && (
        <Alert severity="info" sx={{ py: 0 }}>
          {t("transitActionsUpdateRequired")}
        </Alert>
      )}
      {liveUnavailable && (
        <Box
          sx={{ display: "flex", gap: 0.75, alignItems: "flex-start", color: "text.secondary" }}
          role="status"
        >
          <UpdateDisabledIcon fontSize="small" sx={{ flexShrink: 0, mt: 0.15 }} />
          <Typography variant="caption">{t("transitLiveUpdatesUnavailable")}</Typography>
        </Box>
      )}
      {failed && (
        <Alert severity="error" sx={{ py: 0 }}>
          {t("transitActionFailed")}
        </Alert>
      )}
      {showContinuation && (
        <Button
          variant={nearStop ? "contained" : "outlined"}
          disabled={pending || !supported}
          onClick={() => void run("continue")}
          sx={{ minHeight: 44 }}
        >
          {t(continuationLabels(continuing).confirmation)}
        </Button>
      )}
      <Box sx={{ display: "flex", gap: 1, alignItems: "stretch", flexWrap: "wrap" }}>
        {!arrived && (riding || canBoard) && (
          <Button
            variant={!walking && !skipped && (!riding || alightNudge) ? "contained" : "outlined"}
            startIcon={riding ? <DirectionsWalkIcon /> : <DirectionsTransitIcon />}
            loading={pending}
            disabled={pending || !supported}
            onClick={() => void run(riding ? "alight" : "board")}
            sx={{ minHeight: 44, flex: "1 1 180px", minWidth: 0, lineHeight: 1.4, py: 1 }}
          >
            {t(riding ? "confirmAlight" : "confirmBoard")}
          </Button>
        )}
        {!arrived && (
          <Button
            startIcon={<AltRouteIcon />}
            variant={recovering ? "contained" : "text"}
            aria-label={t("findTransitAlternatives")}
            onClick={onAlternatives}
            disabled={pending}
            sx={{
              minHeight: 44,
              flex: "1 0 auto",
              flexShrink: 0,
              px: 1.25,
            }}
          >
            {t("transitAlternativesShort")}
          </Button>
        )}
        {arrived && undoAvailable && (
          <Button
            startIcon={<UndoIcon />}
            disabled={pending || !supported}
            onClick={() => void run("undo")}
            sx={{ minHeight: 44, flex: 1 }}
          >
            {t("undoTransitAction")}
          </Button>
        )}
      </Box>
      {!arrived && undoAvailable && (
        <Button
          startIcon={<UndoIcon />}
          size="small"
          disabled={pending || !supported}
          onClick={() => void run("undo")}
          sx={{ alignSelf: "flex-end", minHeight: 44, mt: -0.75, mb: -0.75 }}
        >
          {t("undoTransitAction")}
        </Button>
      )}
    </Box>
  );
}
