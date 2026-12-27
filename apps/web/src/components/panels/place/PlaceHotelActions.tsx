"use client";

import HotelOutlinedIcon from "@mui/icons-material/HotelOutlined";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import DialogContent from "@mui/material/DialogContent";
import Typography from "@mui/material/Typography";
import {
  isLodging,
  type Place,
  useCountryFromCoordinates,
  useHotelConfig,
  useHotelOffers,
  useHotelSearchStore,
  useResolvedHotelProviders,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import Dialog from "@/components/ui/Dialog";
import { DialogHeader } from "@/components/ui/DialogHeader";
import { HotelCompareList } from "./HotelCompareList";
import { HotelPriceBadge } from "./HotelPriceBadge";
import { HotelRateOptions } from "./HotelRateOptions";
import { HotelSearchControls } from "./HotelSearchControls";

/**
 * "Check availability" / compare-prices hand-off for lodging places. A pure
 * deep-link hand-off: the button opens a dialog with a date/occupancy picker
 * and a region-filtered OTA compare list. Self-hides for non-lodging places or
 * when no providers resolve.
 */
export function PlaceHotelActions({
  place,
  onOpenPrices,
}: {
  place: Place;
  onOpenPrices?: () => void;
}) {
  const t = useTranslations("place");

  const lodging = isLodging(place);

  // Resolve a country from coordinates when the place carries none, so the OTA
  // list is region-filtered. Only fires for lodging places lacking a country.
  const { data: resolvedCountry } = useCountryFromCoordinates(
    place.coordinates,
    lodging && !place.countryCode,
  );
  const countryCode = place.countryCode ?? resolvedCountry ?? undefined;
  const [open, setOpen] = useState(false);
  // Hotel-aware: resolved only when the dialog is open (each resolve may do a
  // live Wikidata/typeahead lookup server-side; mirrors the deferred offers fetch).
  const { data: providersData } = useResolvedHotelProviders(
    {
      name: place.name,
      lat: place.coordinates[1],
      lng: place.coordinates[0],
      countryCode,
      wikidata: place.osmTags?.wikidata,
    },
    lodging && open,
  );

  const { data: config } = useHotelConfig(lodging);
  const liveEnabled = config?.liveEnabled ?? false;
  const { checkIn, checkOut, adults, rooms, currency, guestNationality } = useHotelSearchStore(
    useShallow((s) => ({
      checkIn: s.checkIn,
      checkOut: s.checkOut,
      adults: s.adults,
      rooms: s.rooms,
      currency: s.currency,
      guestNationality: s.guestNationality,
    })),
  );
  // Only fetch the live rate once the compare dialog is open: the badge lives
  // inside it, so an unopened panel shouldn't spend a (paid) LiteAPI lookup. The
  // Prices tab fetches eagerly via its own hook; the sticky store shares the cache.
  const { data: offers } = useHotelOffers(
    {
      name: place.name,
      lat: place.coordinates[1],
      lng: place.coordinates[0],
      countryCode,
      checkIn,
      checkOut,
      adults,
      rooms,
      currency: currency || config?.defaultCurrency,
      guestNationality: guestNationality || countryCode?.toUpperCase(),
    },
    lodging && liveEnabled && open,
  );

  if (!lodging) return null;
  // Booking.com (universal) always resolves for a lodging place, so the button
  // always has at least one option: no need to gate on the (now deferred) list.
  const providers = providersData?.providers ?? [];

  return (
    <Box sx={{ py: 0.5 }}>
      <Button
        fullWidth
        variant="contained"
        startIcon={<HotelOutlinedIcon />}
        onClick={() => setOpen(true)}
      >
        {t("checkAvailability")}
      </Button>

      <Dialog open={open} onClose={() => setOpen(false)} maxWidth="xs" fullWidth>
        <DialogHeader title={t("comparePrices")} onClose={() => setOpen(false)} />
        <DialogContent>
          {offers?.best && <HotelPriceBadge offer={offers.best} />}
          <Box sx={{ mb: 2 }}>
            <HotelSearchControls />
            {liveEnabled && config && (
              <Box sx={{ mt: 1.25 }}>
                <HotelRateOptions
                  defaultCurrency={config.defaultCurrency}
                  placeCountry={countryCode}
                />
              </Box>
            )}
          </Box>
          <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 0.5 }}>
            {t("allOptions")}
          </Typography>
          <HotelCompareList place={place} providers={providers} countryCode={countryCode} />
          <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mt: 1.5 }}>
            {t("hotelNote")}
          </Typography>
          {onOpenPrices && (
            <Button
              fullWidth
              variant="text"
              onClick={() => {
                setOpen(false);
                onOpenPrices();
              }}
              sx={{ mt: 0.5 }}
            >
              {t("seeAllPrices")}
            </Button>
          )}
        </DialogContent>
      </Dialog>
    </Box>
  );
}
