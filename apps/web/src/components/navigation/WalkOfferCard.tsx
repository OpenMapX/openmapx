"use client";

import DirectionsWalkIcon from "@mui/icons-material/DirectionsWalk";
import LocalParkingIcon from "@mui/icons-material/LocalParking";
import Box from "@mui/material/Box";
import Skeleton from "@mui/material/Skeleton";
import Typography from "@mui/material/Typography";
import {
  formatDuration,
  formatOverviewDistance,
  useDirectionsStore,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { LocationCard, LocationCardAction } from "@/components/panels/locationCard";
import { SAVE_PARKING_NOTICE } from "@/components/panels/parking/saveParkingNotice";
import { useSaveParking } from "@/components/panels/parking/useSaveParking";
import { BottomNotice } from "@/components/ui/BottomNotice";
import { useWalkOffer, type WalkOffer } from "@/lib/navigation/trip/walkOffer";
import { useBackDismiss } from "@/lib/useBackDismiss";
import { useWalkToDestination } from "./useWalkToDestination";

/**
 * Offers to save the parking spot and to walk on after a drive was ended near
 * its destination, until it is closed, another trip begins or a route to somewhere
 * else is planned.
 */
export function WalkOfferCard() {
  const offer = useWalkOffer((s) => s.offer);
  const dismiss = useWalkOffer((s) => s.dismiss);
  const navigating = useNavigationStore((s) => s.status !== "idle");
  useEffect(() => {
    if (navigating) dismiss();
  }, [navigating, dismiss]);
  useEffect(() => {
    if (!offer) return;
    return useDirectionsStore.subscribe(({ waypoints }, before) => {
      const destination = waypoints.at(-1)?.coords;
      if (destination && String(destination) !== String(before.waypoints.at(-1)?.coords)) dismiss();
    });
  }, [offer, dismiss]);
  useBackDismiss(offer !== null, dismiss);
  return offer && !navigating ? <Offer offer={offer} onClose={dismiss} /> : null;
}

function Offer({ offer, onClose }: { offer: WalkOffer; onClose: () => void }) {
  const t = useTranslations("navigation");
  const tParking = useTranslations("parking");
  const locale = useLocale();
  const units = useSettingsStore((s) => s.units);
  const { saveHere } = useSaveParking();
  const { walkingRoute, isWalkingLoading, startWalking, isStarting } = useWalkToDestination(offer);
  /** From the moment the position is asked for. */
  const [isSaving, setIsSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const place = offer.journey?.waypoints.at(-1)?.label;

  const saveParking = async () => {
    setIsSaving(true);
    const outcome = await saveHere({ source: "arrival", mode: offer.mode });
    setIsSaving(false);
    setSaved(outcome === "saved");
    const notice = SAVE_PARKING_NOTICE[outcome];
    setToast(notice && tParking(notice));
  };

  return (
    <>
      <LocationCard
        ariaLabel={t("parkedHere")}
        icon={<LocalParkingIcon color="primary" />}
        onClose={onClose}
        heading={
          <Box role="status">
            <Typography component="h2" variant="subtitle1">
              {t("parkedHere")}
            </Typography>
            <Typography variant="body2" sx={{ color: "text.secondary", overflowWrap: "anywhere" }}>
              {isWalkingLoading && <Skeleton width="60%" />}
              {walkingRoute &&
                `${place ? t("walkTo", { place }) : t("walkToDestination")}: ${formatDuration(walkingRoute.duration, locale)} (${formatOverviewDistance(walkingRoute.distance, units, locale)})`}
            </Typography>
          </Box>
        }
        actions={
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>
            <LocationCardAction
              icon={<LocalParkingIcon />}
              label={tParking("saveParking")}
              disabled={isSaving || saved || isStarting}
              onClick={() => void saveParking()}
            />
            {(isWalkingLoading || walkingRoute) && (
              <LocationCardAction
                primary
                icon={<DirectionsWalkIcon />}
                label={t("startWalking")}
                disabled={!walkingRoute || isSaving || isStarting}
                onClick={() => {
                  void startWalking().then((started) => {
                    if (!started) setToast(t("handoffFailed"));
                  });
                }}
              />
            )}
          </Box>
        }
      />
      <BottomNotice
        open={toast !== null}
        message={toast}
        autoHideDuration={3000}
        onClose={() => setToast(null)}
      />
    </>
  );
}
