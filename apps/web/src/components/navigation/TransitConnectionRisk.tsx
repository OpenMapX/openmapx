"use client";

import DirectionsRunIcon from "@mui/icons-material/DirectionsRun";
import ErrorOutlineIcon from "@mui/icons-material/ErrorOutlined";
import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { useNavigationStore } from "@openmapx/core";
import { currentRideClockMs, onwardConnection } from "@openmapx/core/navigation";
import type { TripLeg } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import { RADIUS } from "@/integration-api/runtime/theme";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { transitClockText } from "@/lib/transitTime";
import { useNow } from "@/lib/useNow";

/** Earliest alternative the rider can reach, or null. */
function nextViableAlternative(
  alternatives: TripLeg["alternatives"],
  walkStartMs: number,
  walkSeconds: number,
  nowMs: number,
): { startTime: string; routeShortName?: string } | null {
  if (!alternatives) return null;
  const viable = alternatives
    .filter((a) => {
      const access = a.accessSeconds ?? walkSeconds;
      return Date.parse(a.startTime) >= Math.max(nowMs, walkStartMs + access * 1000);
    })
    .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());
  return viable[0] ?? null;
}

/**
 * "Connection at risk" warning shown while riding a transit leg whose onward
 * change is tight or already lost — the realtime arrival vs the next leg's
 * departure minus the transfer walk. Amber when tight, red when likely missed,
 * and it surfaces the next viable alternative departure (from MOTIS leg
 * alternatives) so the rider can react early instead of after the miss.
 */
export function TransitConnectionRisk({ legIndex }: { legIndex: number }) {
  const t = useTranslations("navigation");
  const fmt = useDateTimeFormat();
  const now = useNow(5000);
  const itinerary = useNavigationStore((s) => s.itinerary);
  const captures = useNavigationStore((s) => s.transitCaptures);
  const progress = useNavigationStore((s) => s.transitProgress);
  const rideClockMs =
    progress?.phase === "riding"
      ? currentRideClockMs(now, progress.confidence, progress.positionTimestampMs)
      : undefined;
  const reachedAlightAtMs = progress?.reachedAlightAtMs;
  const connection =
    itinerary &&
    !progress?.offPlan &&
    onwardConnection(itinerary, captures, legIndex, rideClockMs, reachedAlightAtMs);
  if (!connection || connection.risk.level === "ok") return null;
  const { nextLeg, walkSeconds, arrivalMs, risk } = connection;

  const missed = risk.level === "missed";
  const walkStartMs = reachedAlightAtMs ?? Math.max(arrivalMs, now);
  const alt = nextViableAlternative(nextLeg.alternatives, walkStartMs, walkSeconds, now);

  return (
    <Box
      role="status"
      aria-live="polite"
      sx={{
        pointerEvents: "auto",
        display: "flex",
        alignItems: "center",
        gap: 1.25,
        px: 2,
        py: 1,
        borderRadius: RADIUS.card,
        boxShadow: 2,
        bgcolor: missed ? "error.main" : "warning.main",
        color: missed ? "error.contrastText" : "warning.contrastText",
      }}
    >
      {missed ? (
        <ErrorOutlineIcon sx={{ flexShrink: 0 }} />
      ) : (
        <DirectionsRunIcon sx={{ flexShrink: 0 }} />
      )}
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 700 }} noWrap>
          {missed
            ? t("connectionMissed")
            : t("connectionTight", { minutes: Math.max(0, Math.round(risk.bufferSeconds / 60)) })}
        </Typography>
        {alt && (
          <Typography variant="caption" noWrap>
            {t("connectionAlternative", {
              time: transitClockText(fmt.time, alt.startTime, nextLeg.from),
            })}
            {alt.routeShortName ? `, ${alt.routeShortName}` : ""}
          </Typography>
        )}
      </Box>
    </Box>
  );
}
