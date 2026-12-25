"use client";

import DeliveryDiningOutlinedIcon from "@mui/icons-material/DeliveryDiningOutlined";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import RestaurantMenuIcon from "@mui/icons-material/RestaurantMenu";
import Box from "@mui/material/Box";
import ButtonBase from "@mui/material/ButtonBase";
import DialogContent from "@mui/material/DialogContent";
import Typography from "@mui/material/Typography";
import type { Place } from "@openmapx/core";
import {
  bareDomain,
  buildDeliveryOpenUrl,
  buildDeliveryOptions,
  classifyDeliveryUrl,
  type DeliveryProviderInfo,
  isFoodPlace,
  resolveOsmMenuUrl,
  resolveOsmOrderUrl,
  safeHref,
  useCountryFromCoordinates,
  useDeliveryProviderCatalog,
  useDeliveryProviders,
  useRestaurantLinks,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { ClickableRow } from "@/components/ui/ClickableRow";
import Dialog from "@/components/ui/Dialog";
import { DialogHeader } from "@/components/ui/DialogHeader";
import { BRAND, RADIUS } from "@/integration-api/runtime/theme";
import { BrandMark } from "../shared/BrandMark";
import { copyActionSx, PlaceCopyButton } from "./PlaceCopyButton";

function FoodRow({
  icon,
  primary,
  secondary,
  onClick,
  href,
  trailing,
  underlineOnHover,
}: {
  icon: ReactNode;
  primary: ReactNode;
  secondary?: ReactNode;
  onClick?: () => void;
  href?: string;
  trailing?: ReactNode;
  underlineOnHover?: boolean;
}) {
  return (
    <Box
      sx={{
        display: "flex",
        gap: 2,
        alignItems: "center",
        mx: -2,
        px: 2,
        "&:hover": { bgcolor: "action.hover" },
        ...copyActionSx,
        ...(underlineOnHover && {
          "&:hover .food-primary": { textDecoration: "underline" },
        }),
      }}
    >
      <ButtonBase
        {...(href ? { href, target: "_blank", rel: "noopener noreferrer" } : { onClick })}
        sx={{ flex: 1, minWidth: 0, gap: 2, py: 1.25, textAlign: "left" }}
      >
        <Box sx={{ color: BRAND, flexShrink: 0, display: "flex" }}>{icon}</Box>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography className="food-primary" variant="body2" sx={{ color: "text.primary" }}>
            {primary}
          </Typography>
          {secondary && (
            <Typography
              variant="caption"
              sx={{
                color: "text.secondary",
                display: "block",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {secondary}
            </Typography>
          )}
        </Box>
        {href && <OpenInNewIcon fontSize="small" sx={{ color: "text.secondary" }} />}
      </ButtonBase>
      {trailing}
    </Box>
  );
}

/**
 * Restaurant Menu + "Place an order" rows for the place overview. Both are
 * pure hand-offs: the Menu row links to the
 * restaurant's own menu (OSM `website:menu` tag, else a crawl of its site); the
 * order row opens a region-filtered "Continue with" list of delivery platforms,
 * each pre-filled with the restaurant name. Self-hides when nothing applies.
 */
export function PlaceFoodActions({ place }: { place: Place }) {
  const t = useTranslations("place");

  const food = isFoodPlace(place);
  const osmMenuUrl = resolveOsmMenuUrl(place);

  // One robots-aware homepage fetch can discover both a missing menu and a
  // strongly signalled first-party online-order link.
  const firstPartyWebsite = place.website ? classifyDeliveryUrl(place.website) === null : false;
  const { data: crawledLinks } = useRestaurantLinks(place.website, food && firstPartyWebsite);
  // When the place carries no country, resolve one from its coordinates so the
  // provider list is region-filtered and the deep links target the right
  // country — otherwise every worldwide platform would show on an un-geocoded
  // POI. Only fires for food places that actually lack a country.
  const { data: resolvedCountry } = useCountryFromCoordinates(
    place.coordinates,
    food && !place.countryCode,
  );
  const countryCode = place.countryCode ?? resolvedCountry ?? undefined;

  const [dialogOpen, setDialogOpen] = useState(false);

  const [lng, lat] = place.coordinates;
  const deliveryParams = {
    name: place.name,
    city: place.city,
    countryCode,
    lat,
    lng,
    postcode: place.osmTags?.["addr:postcode"],
    address: place.address,
  };
  const { data: catalogData } = useDeliveryProviderCatalog(countryCode, food);
  const { data: resolvedProvidersData } = useDeliveryProviders(deliveryParams, food && dialogOpen);

  if (!food) return null;

  const menuUrl = osmMenuUrl ?? crawledLinks?.menuUrl ?? null;
  const directOrderUrl = resolveOsmOrderUrl(place) ?? crawledLinks?.orderUrl ?? null;
  const providers = buildDeliveryOptions(
    place,
    resolvedProvidersData?.providers ?? catalogData?.providers ?? [],
    crawledLinks?.providerOrderUrls,
  );

  const openProvider = (provider: DeliveryProviderInfo) => {
    const url = provider.url ?? buildDeliveryOpenUrl(provider.id, deliveryParams);
    window.open(url, "_blank", "noopener,noreferrer");
    setDialogOpen(false);
  };

  const openDirectOrder = () => {
    if (directOrderUrl) window.open(directOrderUrl, "_blank", "noopener,noreferrer");
  };

  if (!menuUrl && !directOrderUrl && providers.length === 0) return null;

  return (
    <>
      {menuUrl && (
        <FoodRow
          icon={<RestaurantMenuIcon />}
          primary={t("menu")}
          secondary={bareDomain(menuUrl)}
          href={safeHref(menuUrl)}
          underlineOnHover
          trailing={<PlaceCopyButton value={menuUrl} />}
        />
      )}
      {directOrderUrl && (
        <FoodRow
          icon={<DeliveryDiningOutlinedIcon />}
          primary={t("orderDirect")}
          secondary={bareDomain(directOrderUrl)}
          onClick={openDirectOrder}
          underlineOnHover
          trailing={<OpenInNewIcon fontSize="small" sx={{ color: "text.secondary" }} />}
        />
      )}
      {providers.length > 0 && (
        <FoodRow
          icon={<DeliveryDiningOutlinedIcon />}
          primary={t("orderDelivery")}
          onClick={() => setDialogOpen(true)}
        />
      )}

      <Dialog open={dialogOpen} onClose={() => setDialogOpen(false)} maxWidth="xs" fullWidth>
        <DialogHeader title={t("deliveryDialogTitle")} onClose={() => setDialogOpen(false)} />
        <DialogContent>
          {providers.map((provider) => (
            <ClickableRow
              key={provider.id}
              onClick={() => openProvider(provider)}
              sx={{
                width: "calc(100% + 16px)",
                gap: 1.5,
                py: 1.25,
                px: 1,
                mx: -1,
                borderRadius: RADIUS.card,
                cursor: "pointer",
                "&:hover": { bgcolor: "action.hover" },
              }}
            >
              <BrandMark branding={{ name: provider.name, color: provider.color }} size={28} />
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography variant="body2" sx={{ fontWeight: 500 }}>
                  {provider.linkKind === "exact"
                    ? t("deliveryExact", { provider: provider.name })
                    : provider.linkKind === "search"
                      ? t("deliverySearch", { provider: provider.name })
                      : t("deliveryBrowse", {
                          provider: provider.name,
                          city: place.city ?? place.address,
                        })}
                </Typography>
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                  {provider.evidence === "delivery-partner"
                    ? t("deliveryPartner")
                    : provider.availability === "confirmed"
                      ? t("deliveryConfirmed")
                      : t("deliveryUnconfirmed")}{" "}
                  ({provider.domain})
                </Typography>
              </Box>
              <OpenInNewIcon fontSize="inline" sx={{ color: "text.disabled", flexShrink: 0 }} />
            </ClickableRow>
          ))}
          <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mt: 1.5 }}>
            {t("deliveryNote")}
          </Typography>
        </DialogContent>
      </Dialog>
    </>
  );
}
