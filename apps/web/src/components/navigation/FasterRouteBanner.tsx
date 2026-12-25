"use client";

import AltRouteIcon from "@mui/icons-material/AltRoute";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import { formatDuration, useNavigationStore, useSettingsStore } from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { useInterval } from "@/hooks/useTimers";
import { RADIUS } from "@/integration-api/runtime/theme";
import { haptics } from "@/lib/haptics";
import { useGroundRouteChange } from "@/lib/mobile/useGroundRouteChange";
import { useNavigationVoice } from "@/lib/navigation/useNavigationVoice";

/** Seconds the offer stands before it is taken automatically. */
const AUTO_ACCEPT_SECONDS = 10;

/**
 * Offers a faster route found mid-drive. Automatic switching is only available
 * for a router-selected route when the driver has explicitly enabled it;
 * manually selected routes always wait for a deliberate answer.
 */
export function FasterRouteBanner() {
  const t = useTranslations("navigation");
  const locale = useLocale();
  const speak = useNavigationVoice(locale);
  const proposal = useNavigationStore((s) => s.fasterRoute);
  const routeSelectionIntent = useNavigationStore((s) => s.routeSelectionIntent);
  const voiceEnabled = useNavigationStore((s) => s.voiceEnabled);
  const { acceptFasterRoute } = useGroundRouteChange();
  const dismiss = useNavigationStore((s) => s.dismissFasterRoute);
  const fasterRoutesEnabled = useSettingsStore((s) => s.fasterRoutes);
  const autoSwitchSetting = useSettingsStore((s) => s.autoSwitchFasterRoutes);
  const [remaining, setRemaining] = useState(AUTO_ACCEPT_SECONDS);
  const announcedRef = useRef<number | null>(null);
  const autoAcceptedProposalRef = useRef<number | null>(null);
  const autoSwitch =
    fasterRoutesEnabled && autoSwitchSetting && routeSelectionIntent === "automatic";

  const savedText = proposal ? formatDuration(proposal.savedSeconds, locale) : "";

  useEffect(() => {
    if (!proposal) {
      announcedRef.current = null;
      return;
    }
    if (announcedRef.current === proposal.proposedAtMs) return;
    announcedRef.current = proposal.proposedAtMs;
    haptics.warn();
    if (voiceEnabled) speak(t("fasterRouteAnnounce", { saving: savedText }));
  }, [proposal, voiceEnabled, speak, t, savedText]);

  // Count down against a fixed deadline rather than decrementing per tick, and
  // accept from the interval body rather than from inside a state updater.
  // Updater functions must be pure — React invokes them more than once in
  // development — and a wall-clock deadline also survives the interval being
  // throttled while the tab is backgrounded, where decrementing would stall.
  useEffect(() => {
    if (!proposal || !autoSwitch) {
      autoAcceptedProposalRef.current = null;
      return;
    }
    const deadline = proposal.proposedAtMs + AUTO_ACCEPT_SECONDS * 1000;
    setRemaining(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
  }, [proposal, autoSwitch]);

  useInterval(
    () => {
      if (!proposal || autoAcceptedProposalRef.current === proposal.proposedAtMs) return;
      const deadline = proposal.proposedAtMs + AUTO_ACCEPT_SECONDS * 1000;
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setRemaining(left);
      if (left <= 0) {
        autoAcceptedProposalRef.current = proposal.proposedAtMs;
        void acceptFasterRoute("automatic");
      }
    },
    proposal && autoSwitch ? 1000 : null,
  );

  if (!proposal || !fasterRoutesEnabled) return null;

  return (
    <Box
      data-testid="faster-route-banner"
      role="status"
      aria-live="polite"
      sx={{
        alignSelf: "flex-start",
        bgcolor: "background.paper",
        borderRadius: RADIUS.card,
        px: 1.5,
        py: 1,
        display: "flex",
        alignItems: "center",
        gap: 1,
        boxShadow: 2,
      }}
    >
      <AltRouteIcon fontSize="small" color="success" />
      <Box>
        <Typography variant="body2" sx={{ fontWeight: 600 }}>
          {t("fasterRouteTitle")} {t("fasterRouteSaving", { saving: savedText })}
        </Typography>
        {proposal.route.summary && (
          <Typography variant="body2">{proposal.route.summary}</Typography>
        )}
        <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
          {autoSwitch ? t("fasterRouteCountdown", { seconds: remaining }) : t("fasterRouteManual")}
        </Typography>
      </Box>
      <Button data-testid="faster-route-dismiss" size="small" variant="contained" onClick={dismiss}>
        {t("fasterRouteDismiss")}
      </Button>
      <Button
        data-testid="faster-route-accept"
        size="small"
        variant="outlined"
        onClick={() => void acceptFasterRoute("userSelected")}
      >
        {t("fasterRouteAccept")}
      </Button>
    </Box>
  );
}
