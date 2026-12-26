"use client";

import AccessibleIcon from "@mui/icons-material/Accessible";
import DirectionsBikeIcon from "@mui/icons-material/DirectionsBike";
import DirectionsTransitIcon from "@mui/icons-material/DirectionsTransit";
import DirectionsWalkIcon from "@mui/icons-material/DirectionsWalk";
import NotificationImportantIcon from "@mui/icons-material/NotificationImportant";
import Box from "@mui/material/Box";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { type TransitProgress, useNavigationStore, useVehicleJourney } from "@openmapx/core";
import type { TransitTransfer } from "@openmapx/core/navigation";
import {
  isApproachingTransitAlight,
  selectLegPlatform,
  transitAlightPrompt,
  transitBoardPrompt,
} from "@openmapx/core/navigation";
import type { TripLeg } from "@openmapx/mobility-core/transit";
import { useLocale, useTranslations } from "next-intl";
import { useEffect } from "react";
import { tripPlaceName } from "@/components/panels/directions/transitSummary";
import { OccupancyIndicator } from "@/components/panels/transit/OccupancyIndicator";
import { PlatformBadge } from "@/components/panels/transit/PlatformBadge";
import { RouteBadge } from "@/components/panels/transit/RouteBadge";
import {
  TransitDataStatus,
  TransitQueryNotice,
} from "@/components/panels/transit/TransitDataStatus";
import { RADIUS } from "@/integration-api/runtime/theme";
import { haptics } from "@/lib/haptics";
import { useMobileRuntime } from "@/lib/mobile/useMobileRuntime";
import { notifyGetOff, playAlarmTone } from "@/lib/navigation/navNotify";
import { claimBrowserTransitCue } from "@/lib/navigation/transitCueLedger";
import { useNavigationVoice } from "@/lib/navigation/useNavigationVoice";
import { useTripEndLabels } from "@/lib/navigation/useTripEndLabels";
import { trainLabel } from "@/lib/trainLabel";
import { useNow } from "@/lib/useNow";
import { NavBannerShell } from "./NavBannerShell";
import { TransitTransferCard } from "./TransitTransferCard";

/**
 * Transit follow-along banner for the current leg. Reuses {@link NavBannerShell}
 * so it matches the driving {@link ManeuverBanner}: a brand-coloured card with the mode
 * badge + "{line} to {destination}" + a leg counter, the live next-stop preview
 * in the darkened sub-row (the transit analogue of the driving "Then …" line),
 * and — when the alight stop is one away — a prominent "get off now" card below
 * (mirroring how the driving banner surfaces an approach alert beneath itself).
 */
export function TransitLegBanner({
  leg,
  legIndex,
  transitProgress,
  transfer,
  continuesAs,
  source,
}: {
  source?: string;
  leg: TripLeg;
  legIndex: number;
  transitProgress: TransitProgress | null;
  /** The upcoming change onto another line, when this ride is not the last. */
  transfer?: TransitTransfer | null;
  /** The ride this vehicle goes on to, when the rider stays seated at the end of this one. */
  continuesAs?: TripLeg | null;
}) {
  const t = useTranslations("navigation");
  const tt = useTranslations("transit");
  const now = useNow(30_000);
  const locale = useLocale();
  const speak = useNavigationVoice(locale);
  const voiceEnabled = useNavigationStore((s) => s.voiceEnabled);
  const isTransitLeg = leg.mode !== "walking" && !!leg.route;
  const endLabels = useTripEndLabels();
  // The shell captured this leg's stops before the trip started and keeps them
  // in the session. Querying again would be a second live-data owner, and the
  // one that stops working underground.
  const { browserAuthority } = useMobileRuntime();
  const journeyQuery = useVehicleJourney(
    browserAuthority && isTransitLeg ? (leg.tripId ?? null) : null,
  );
  const { data: journey } = journeyQuery;
  const line = leg.route?.shortName || leg.route?.longName || "";

  const captures = useNavigationStore((s) => s.transitCaptures);
  const capture = captures.find(
    (c) => c.legIndex === legIndex && c.tripId === leg.tripId && c.status === "captured",
  );
  const legStops = capture?.stops ?? [];
  const cursor = transitProgress?.stopCursor ?? 1;
  const nextStopName = legStops[cursor]?.name ?? null;
  const stopsRemaining = Math.max(0, legStops.length - cursor);

  // Boarding platform is only relevant until you're on board; once under way the
  // alight platform (surfaced on the "get off" card) is what matters.
  const departed = transitProgress?.phase === "riding";
  // Only aboard can the next stop be the one to get off at; waiting at the
  // boarding stop, a fix just past its pole must not sound the get-off alarm.
  const alightSoon =
    departed &&
    transitProgress?.confidence === "gps" &&
    !leg.cancelled &&
    isApproachingTransitAlight(legStops, cursor, transitProgress.position);
  const boarding = selectLegPlatform(leg, legIndex, captures, "departure");
  const alighting = selectLegPlatform(leg, legIndex, captures, "arrival");
  const boardingPlatform = boarding.code;
  const alightPlatform = alighting.code;
  // Show the vehicle's destination sign when it adds information beyond the
  // alight stop already named in the title.
  const headsign = leg.headsign && leg.headsign !== leg.to.name ? leg.headsign : undefined;
  // Prefer the live vehicle's crowding, falling back to the planned leg value.
  const occupancy = journey?.occupancy ?? leg.occupancy;
  // Specific vehicle identity ("RE 10123, DB Regio") to find the right train.
  const identity = [trainLabel(leg), leg.operatorName].filter(Boolean).join(", ");
  // Bus-stop signage code, shown while boarding when there's no platform.
  const boardingStopCode = leg.from.stopCode;
  // OSM floor of the board/alight platform (0 = ground, hidden as implicit).
  const boardingLevel = leg.from.level != null && leg.from.level !== 0 ? leg.from.level : null;
  const alightLevel = leg.to.level != null && leg.to.level !== 0 ? leg.to.level : null;

  // Fire the haptic pulse — and, when voice is on, the alight/transfer cue —
  // once per ride. Staying aboard and getting off are separate prompts: a live
  // update can turn one into the other.
  const staysAboard = !!continuesAs;
  // biome-ignore lint/correctness/useExhaustiveDependencies: announce once per ride and decision, not for each change of its wording.
  useEffect(() => {
    if (!browserAuthority) return;
    if (alightSoon && claimBrowserTransitCue(`${staysAboard ? "stay" : "alight"}:${legIndex}`)) {
      if (!staysAboard) {
        haptics.warn();
        // Get-off alarm: an attention tone always, and a system notification when
        // the app is backgrounded / screen locked so the rider is woken in time.
        playAlarmTone();
        if (typeof document !== "undefined" && document.hidden) {
          void notifyGetOff(t("alightSoon"), t("alightAt", { place: leg.to.name }));
        }
      }
      const prompt = transitAlightPrompt(leg, transfer, continuesAs);
      if (voiceEnabled && prompt) {
        speak(
          prompt.kind === "alight"
            ? t("voiceAlight", { stop: prompt.stop })
            : t(prompt.kind === "stay" ? "voiceStayAboard" : "voiceTransfer", {
                stop: prompt.stop,
                line: prompt.line,
              }),
        );
      }
    }
  }, [alightSoon, legIndex, staysAboard]);

  // Speak the boarding cue once while the rider waits for a ride: when the ride
  // becomes the current leg, or once a cancelled one runs after all. Off the
  // plan after getting off early, the rider is not at its stop. An undone tap
  // or a replaced trip can lead to the same ride anew, which makes it due again.
  const legEnteredAtMs = useNavigationStore((s) => s.transitTickState?.legEnteredAtMs);
  const waiting = transitProgress?.phase === "waiting-to-board" && !transitProgress.offPlan;
  const boardPrompt = waiting ? transitBoardPrompt(leg, legIndex, captures) : null;
  const mayBoard = boardPrompt !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: announce once per entry into the leg, not for each change of its wording.
  useEffect(() => {
    if (!browserAuthority || !boardPrompt) return;
    if (!claimBrowserTransitCue(`boarding:${legIndex}:${legEnteredAtMs}`) || !voiceEnabled) return;
    const { destination, platform } = boardPrompt;
    speak(
      platform
        ? t("voiceBoardPlatform", { line, destination, platform })
        : t("voiceBoard", { line, destination }),
    );
  }, [legIndex, leg.tripId, legEnteredAtMs, mayBoard]);

  const leading =
    leg.mode === "walking" || !leg.route ? (
      <DirectionsWalkIcon sx={{ fontSize: 40 }} />
    ) : (
      <RouteBadge
        shortName={leg.route.shortName}
        color={leg.route.color}
        textColor={leg.route.textColor}
        mode={leg.mode}
        size="medium"
      />
    );

  // Aboard, what matters is where to get off and how long until then; the
  // next stop moves to the sub-row, where driving shows its "Then" line.
  const riding = departed && isTransitLeg && !leg.cancelled && legStops.length > 0;
  const alightStop = legStops[legStops.length - 1];
  const alightIso = alightStop?.expectedArrival ?? leg.endTime;
  const minutesToAlight = alightIso
    ? Math.max(0, Math.round((new Date(alightIso).getTime() - now) / 60_000))
    : null;

  const title =
    leg.mode === "walking"
      ? t("walkTo", { place: tripPlaceName(leg.to, endLabels.destination) })
      : leg.cancelled
        ? [line, tt("canceled")].filter(Boolean).join(": ")
        : riding && !continuesAs
          ? t("alightAt", { place: leg.to.name })
          : t(departed ? "ride" : "boardSelectedLine", {
              line,
              to: !departed ? (leg.headsign ?? leg.to.name) : leg.to.name,
            });

  const stopCount = (count: number) =>
    continuesAs ? t("stopsToGo", { count }) : t("alightAtCount", { place: leg.to.name, count });

  // Sub-row: the live next-stop / alight preview for transit legs. Hidden while
  // `alightSoon`, since the prominent card below carries that message instead,
  // and aboard once the next stop is the one to get off at.
  const secondary =
    isTransitLeg && !leg.cancelled && !alightSoon && !(riding && stopsRemaining <= 1) ? (
      <Typography variant="body2" sx={{ opacity: 0.9, lineHeight: 1.45 }}>
        {riding && nextStopName
          ? t("nextStop", { stop: nextStopName })
          : !departed && legStops.length > 1
            ? // Still at the boarding stop: the whole ride lies ahead.
              stopCount(legStops.length - 1)
            : stopsRemaining > 0
              ? stopCount(stopsRemaining)
              : t("stopCountUnavailable")}
      </Typography>
    ) : undefined;

  return (
    <>
      <NavBannerShell
        leading={leading}
        secondary={secondary}
        trailing={
          isTransitLeg && (occupancy || leg.bikesAllowed || leg.wheelchairAccessible) ? (
            <Box sx={{ display: "flex", alignItems: "center", gap: 0.5, flexShrink: 0 }}>
              {occupancy && <OccupancyIndicator level={occupancy} size={24} />}
              {leg.bikesAllowed && (
                <Tooltip title={t("bikesAllowed")} placement="left" arrow>
                  <DirectionsBikeIcon aria-label={t("bikesAllowed")} fontSize="small" />
                </Tooltip>
              )}
              {leg.wheelchairAccessible && (
                <Tooltip title={t("wheelchairAccessible")} placement="left" arrow>
                  <AccessibleIcon aria-label={t("wheelchairAccessible")} fontSize="small" />
                </Tooltip>
              )}
            </Box>
          ) : undefined
        }
      >
        <Typography
          variant="h6"
          sx={{ lineHeight: 1.25, fontWeight: 600, overflowWrap: "anywhere" }}
        >
          {title}
        </Typography>
        {riding && stopsRemaining > 0 && (
          <Typography variant="body2" sx={{ fontWeight: 500, mt: 0.25 }}>
            {minutesToAlight === null
              ? t("stopsToGo", { count: stopsRemaining })
              : t("rideRemaining", { count: stopsRemaining, minutes: minutesToAlight })}
          </Typography>
        )}
        {isTransitLeg && (
          <TransitDataStatus
            now={now}
            realtime={leg.realtime}
            freshness={journeyQuery.freshness}
            source={source}
            queryFailed={journeyQuery.isError}
            onBanner
          />
        )}
        {isTransitLeg &&
          (((departed || leg.cancelled) && headsign) ||
            (!departed && (boardingPlatform || boardingStopCode || boardingLevel != null))) && (
            <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, mt: 0.25, minWidth: 0 }}>
              {(departed || leg.cancelled) && headsign && (
                <Typography variant="caption" sx={{ opacity: 0.9 }} noWrap>
                  {t("towards", { headsign })}
                </Typography>
              )}
              {!departed && boardingPlatform ? (
                <PlatformBadge
                  code={boardingPlatform}
                  tone="onBanner"
                  changed={boarding.changed}
                  scheduledCode={boarding.scheduledCode}
                />
              ) : !departed && boardingStopCode ? (
                <Typography variant="caption" sx={{ opacity: 0.9 }} noWrap>
                  {t("stopCode", { code: boardingStopCode })}
                </Typography>
              ) : null}
              {!departed && boardingLevel != null && (
                <Typography variant="caption" sx={{ opacity: 0.9 }} noWrap>
                  {t("levelShort", { level: boardingLevel })}
                </Typography>
              )}
            </Box>
          )}
        {/* Which train to look for: moot once aboard. */}
        {isTransitLeg && identity && !riding && (
          <Typography variant="caption" sx={{ opacity: 0.8, display: "block", mt: 0.25 }} noWrap>
            {identity}
          </Typography>
        )}
      </NavBannerShell>
      {isTransitLeg && (
        <TransitQueryNotice
          onMap
          failed={journeyQuery.isError}
          partial={journeyQuery.freshness?.isPartial}
          onRetry={
            browserAuthority
              ? () => {
                  void journeyQuery.refetch();
                }
              : undefined
          }
          retrying={journeyQuery.isFetching}
        />
      )}
      {alightSoon && transfer && !transfer.nextLeg.cancelled ? (
        <TransitTransferCard
          fromLeg={leg}
          nextLeg={transfer.nextLeg}
          walkSeconds={transfer.walkSeconds}
        />
      ) : alightSoon ? (
        <Box
          role="status"
          aria-live="polite"
          sx={{
            pointerEvents: "auto",
            display: "flex",
            alignItems: "center",
            gap: 1.5,
            px: 2,
            py: 1.25,
            bgcolor: "background.paper",
            color: "text.primary",
            borderRadius: RADIUS.card,
            boxShadow: 1,
          }}
        >
          {continuesAs ? (
            <DirectionsTransitIcon sx={{ fontSize: 28, color: "primary.main" }} />
          ) : (
            <NotificationImportantIcon sx={{ fontSize: 28, color: "primary.main" }} />
          )}
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
              {t(continuesAs ? "stayOnBoard" : "alightSoon")}
            </Typography>
            {transfer?.nextLeg.cancelled && (
              <Typography variant="body2" sx={{ fontWeight: 700 }}>
                {tt("nextServiceCanceled")}
                {transfer.nextLeg.route?.shortName ? `: ${transfer.nextLeg.route.shortName}` : ""}
              </Typography>
            )}
            {continuesAs ? (
              <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, minWidth: 0 }}>
                {continuesAs.route && (
                  <RouteBadge
                    shortName={continuesAs.route.shortName}
                    color={continuesAs.route.color}
                    textColor={continuesAs.route.textColor}
                    mode={continuesAs.mode}
                  />
                )}
                <Typography variant="caption" noWrap>
                  {t("towards", { headsign: continuesAs.headsign ?? continuesAs.to.name })}
                </Typography>
              </Box>
            ) : (
              <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, minWidth: 0 }}>
                <Typography variant="caption" noWrap>
                  {t("alightAt", { place: leg.to.name })}
                </Typography>
                {alightPlatform && (
                  <PlatformBadge
                    code={alightPlatform}
                    scheduledCode={alighting.scheduledCode}
                    tone="surface"
                  />
                )}
                {alightLevel != null && (
                  <Typography variant="caption" noWrap>
                    {t("levelShort", { level: alightLevel })}
                  </Typography>
                )}
              </Box>
            )}
          </Box>
        </Box>
      ) : null}
    </>
  );
}
