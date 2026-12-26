"use client";

import AltRouteIcon from "@mui/icons-material/AltRoute";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import { formatDuration, type RouteOffer, useNavigationStore } from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { RADIUS } from "@/integration-api/runtime/theme";
import { useMobileRuntimeContext } from "@/lib/mobile/MobileRuntimeProvider";
import { useNow } from "@/lib/useNow";

/** Offers the faster route that the trip found mid-drive. */
export function FasterRouteBanner() {
  const offer = useNavigationStore((s) => s.routeOffer);
  return offer ? <Offer key={offer.offerId} offer={offer} /> : null;
}

function Offer({ offer }: { offer: RouteOffer }) {
  const t = useTranslations("navigation");
  const locale = useLocale();
  const { commands } = useMobileRuntimeContext();
  // The trip switches by itself at that time; this only counts down to it.
  const { acceptAtMs } = offer;
  const now = useNow(1000);
  const answer = (value: "accept" | "dismiss") => {
    // An offer that is gone by now needs no answer.
    void commands?.answerOffer(offer.offerId, value).catch(() => {});
  };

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
          {acceptAtMs === undefined
            ? t("fasterRouteManual")
            : t("fasterRouteCountdown", {
                seconds: Math.max(0, Math.ceil((acceptAtMs - now) / 1000)),
              })}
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
