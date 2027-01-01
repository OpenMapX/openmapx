"use client";

import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import PlaceIcon from "@mui/icons-material/Place";
import Box from "@mui/material/Box";
import Divider from "@mui/material/Divider";
import IconButton from "@mui/material/IconButton";
import Link from "@mui/material/Link";
import Typography from "@mui/material/Typography";
import {
  buildLicensingHtml,
  coordinateId,
  createPlace,
  type LngLat,
  PANEL,
  type StreetLevelCapabilities,
  type StreetLevelImage,
  safeHref,
  usePlaceStore,
  useReverseGeocoding,
  useSearchStore,
  useSidebarStore,
} from "@openmapx/core";
import {
  buildAttributionPresentation,
  dedupeAttributionHtml,
  parseAttributionHtml,
} from "@openmapx/core/attribution";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { AttributionText } from "@/components/ui/AttributionText";
import { useMap } from "@/integration-api/map/MapContext";
import { OVER_PHOTO, RADIUS } from "@/integration-api/runtime/theme";
import { SEARCH_BAR_CLEARANCE } from "@/lib/layout";
import { createManagedTimeout } from "@/lib/timers";
import { locationCredits, locationEvidence } from "../mapLocation";

/** Capture month and year in the active locale, or null when unknown. */
export function formatCaptureDate(capturedAt: string | undefined, locale: string): string | null {
  if (!capturedAt) return null;
  const date = new Date(capturedAt);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString(locale, { month: "short", year: "numeric" });
}

export function StreetLevelInfoCard({
  image,
  provider,
  onClose,
}: {
  image: StreetLevelImage;
  provider: StreetLevelCapabilities;
  onClose: () => void;
}) {
  const t = useTranslations("streetLevel");
  const tc = useTranslations("common");
  const locale = useLocale();
  const { flyTo } = useMap();
  const setSelectedPlace = usePlaceStore((s) => s.setSelectedPlace);
  const setQuery = useSearchStore((s) => s.setQuery);
  const setIsFocused = useSearchStore((s) => s.setIsFocused);

  // Apply immediately on the first image, debounce subsequent navigations by
  // 1s so arrowing quickly through a sequence doesn't spam the geocoder.
  // Depend on the scalar coordinates rather than the tuple: `image` is a fresh
  // object on every hop, so the array identity would retrigger constantly.
  const [debouncedLngLat, setDebouncedLngLat] = useState<LngLat | null>(null);
  const isFirstImage = useRef(true);
  const [lng, lat] = image.lngLat;

  useEffect(() => {
    const next: LngLat = [lng, lat];
    if (isFirstImage.current) {
      isFirstImage.current = false;
      setDebouncedLngLat(next);
      return;
    }
    const timer = createManagedTimeout();
    timer.schedule(() => setDebouncedLngLat(next), 1000);
    return () => timer.cancel();
  }, [lng, lat]);

  const { data: result } = useReverseGeocoding(debouncedLngLat, locale);
  const reverseGeo = debouncedLngLat?.[0] === lng && debouncedLngLat[1] === lat ? result : null;
  const visible = (image.contributors ?? [])
    .map((receipt) => buildAttributionPresentation(receipt, "image").visibleHtml)
    .filter(Boolean);
  const credit = image.licensing
    ? buildLicensingHtml({
        ...image.licensing,
        bindings: image.licensing.bindings.filter((b) => b.scope !== "service"),
      })
    : "";
  const showFileGrant =
    credit &&
    !visible.some(
      (html) =>
        dedupeAttributionHtml([html, credit]).length === 1 &&
        dedupeAttributionHtml([html, credit])[0] === html,
    );
  const showAuthor =
    image.author && !visible.some((html) => parseAttributionHtml(html).text === image.author);
  const captureDate = formatCaptureDate(image.capturedAt, locale);

  const showOnMap = () => {
    if (debouncedLngLat && reverseGeo) {
      const label = reverseGeo.address;
      const address = [reverseGeo.address, reverseGeo.city].filter(Boolean).join(", ");
      setQuery(label);
      setIsFocused(false);
      flyTo(debouncedLngLat, 17);
      setSelectedPlace(
        createPlace({
          ...locationEvidence(null, reverseGeo, true),
          primaryScheme: "coordinate",
          ids: { coordinate: coordinateId(debouncedLngLat) },
          name: label,
          address,
          coordinates: debouncedLngLat,
          category: "address",
        }),
      );
      useSidebarStore.getState().openSidebar(PANEL.PLACE);
    }
    onClose();
  };

  return (
    <Box
      sx={{
        position: "absolute",
        // Below the viewer's search bar, which already clears the status bar.
        top: SEARCH_BAR_CLEARANCE,
        left: "calc(12px + var(--omx-safe-left))",
        zIndex: 10,
        bgcolor: OVER_PHOTO.scrimStrong,
        borderRadius: RADIUS.card,
        p: "12px 14px",
        minWidth: 260,
        // On a phone the search bar spans the width, so the viewer's close
        // button sits beside this card and needs its room.
        maxWidth: {
          xs: "calc(100% - 92px - var(--omx-safe-left) - var(--omx-safe-right))",
          sm: 340,
        },
        color: OVER_PHOTO.text,
        backdropFilter: "blur(4px)",
      }}
    >
      <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1 }}>
        <IconButton
          size="small"
          onClick={onClose}
          sx={{ color: OVER_PHOTO.text, p: 0, mt: 0.3, flexShrink: 0 }}
          aria-label={tc("back")}
        >
          <ArrowBackIcon fontSize="small" />
        </IconButton>

        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography
            component="p"
            variant="subtitle1"
            sx={{
              fontWeight: 700,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {reverseGeo?.address ?? t("unknownLocation")}
          </Typography>
          {reverseGeo?.city && (
            <Typography
              component="p"
              variant="caption"
              sx={{
                color: OVER_PHOTO.textSecondary,
                mt: 0.25,
              }}
            >
              {reverseGeo.city}
            </Typography>
          )}
        </Box>

        <Box sx={{ display: "flex", alignItems: "center", flexShrink: 0, ml: 0.5 }}>
          <Box
            sx={{
              width: "1px",
              height: 32,
              bgcolor: OVER_PHOTO.line,
              mr: 0.5,
            }}
          />
          <IconButton
            size="small"
            onClick={showOnMap}
            sx={{
              color: OVER_PHOTO.textSecondary,
              p: 0.5,
            }}
            disabled={!reverseGeo}
            aria-label={t("showOnMap")}
          >
            <PlaceIcon fontSize="small" />
          </IconButton>
        </Box>
      </Box>

      <AttributionStrip
        attributions={locationCredits(null, reverseGeo, ["address", "city"])}
        color={OVER_PHOTO.text}
      />
      <Box sx={{ display: "flex", alignItems: "center", gap: 1, mt: 1.25 }}>
        <Box
          sx={{
            width: 12,
            height: 12,
            borderRadius: RADIUS.full,
            bgcolor: provider.color,
            flexShrink: 0,
          }}
        />
        <Typography variant="body2">
          {image.pageUrl ? (
            <Link
              color="inherit"
              href={safeHref(image.pageUrl)}
              target="_blank"
              rel="noopener noreferrer"
            >
              {provider.name}
            </Link>
          ) : (
            provider.name
          )}
        </Typography>
      </Box>

      <AttributionStrip
        attributions={[...(image.contributors ?? [])]}
        surface="image"
        variant="plain"
        key={image.id}
        color={OVER_PHOTO.text}
      />
      {showAuthor && (
        <Typography
          component="p"
          variant="caption"
          sx={{
            color: OVER_PHOTO.textSecondary,
            overflowWrap: "anywhere",
            mt: 0.5,
          }}
        >
          {image.author}
        </Typography>
      )}

      <Divider
        sx={{
          bgcolor: OVER_PHOTO.line,
          my: 1,
        }}
      />

      <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1 }}>
        <Typography component="p" variant="caption" sx={{ color: OVER_PHOTO.textSecondary }}>
          {captureDate ?? ""}
        </Typography>
        {showFileGrant && <AttributionText html={credit} sx={{ color: "inherit" }} />}
      </Box>
    </Box>
  );
}
