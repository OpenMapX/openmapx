"use client";

import AltRouteIcon from "@mui/icons-material/AltRoute";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import {
  formatDuration,
  type RouteOffer,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { RADIUS } from "@/integration-api/runtime/theme";
import { useMobileRuntimeContext } from "@/lib/mobile/MobileRuntimeProvider";
import { useNow } from "@/lib/useNow";

/** How long the offer stands before the page takes it, where the driver wants that. */
const AUTO_SWITCH_MS = 10_000;

/** Offers the faster route that the trip found mid-drive. */
export function FasterRouteBanner() {
  const offer = useNavigationStore((s) => s.routeOffer);
  return offer ? <Offer key={offer.offerId} offer={offer} /> : null;
}

function Offer({ offer }: { offer: RouteOffer }) {
  const t = useTranslations("navigation");
  const locale = useLocale();
  const { commands } = useMobileRuntimeContext();
  // A route the driver chose waits for the driver's answer.
  const switches = useSettingsStore((s) => s.autoSwitchFasterRoutes);
  const chosen = useNavigationStore((s) => s.routeSelectionIntent === "userSelected");
  const automatic = switches && !chosen;
  // Counted from when the driver can see the offer.
  const [shownAtMs] = useState(Date.now);
  const leftMs = shownAtMs + AUTO_SWITCH_MS - useNow(1000);
  const due = automatic && leftMs <= 0;
  const answer = useCallback(
    (value: "accept" | "switch" | "dismiss") => {
      // An offer that is gone by now needs no answer.
      void commands?.answerOffer(offer.offerId, value).catch(() => {});
    },
    [commands, offer.offerId],
  );
  useEffect(() => {
    if (due) answer("switch");
  }, [due, answer]);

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
          {t("fasterRouteTitle")}{" "}
          {t("fasterRouteSaving", { saving: formatDuration(offer.savedSeconds, locale) })}
        </Typography>
        {offer.route.summary && <Typography variant="body2">{offer.route.summary}</Typography>}
        <Typography component="p" variant="caption" sx={{ color: "text.secondary" }}>
          {automatic
            ? t("fasterRouteCountdown", { seconds: Math.max(0, Math.ceil(leftMs / 1000)) })
            : t("fasterRouteManual")}
        </Typography>
      </Box>
      <Button
        data-testid="faster-route-dismiss"
        size="small"
        variant="contained"
        onClick={() => answer("dismiss")}
      >
        {t("fasterRouteDismiss")}
      </Button>
      <Button
        data-testid="faster-route-accept"
        size="small"
        variant="outlined"
        onClick={() => answer("accept")}
      >
        {t("fasterRouteAccept")}
      </Button>
    </Box>
  );
}
