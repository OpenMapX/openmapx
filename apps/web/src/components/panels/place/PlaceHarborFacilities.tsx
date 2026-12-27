"use client";

import type { HarborFacility } from "@integrations/overlay-nautical/harbors";
import AnchorIcon from "@mui/icons-material/Anchor";
import BoltIcon from "@mui/icons-material/Bolt";
import BuildIcon from "@mui/icons-material/Build";
import DirectionsBoatIcon from "@mui/icons-material/DirectionsBoat";
import LocalGasStationIcon from "@mui/icons-material/LocalGasStation";
import LocalLaundryServiceIcon from "@mui/icons-material/LocalLaundryService";
import PlumbingIcon from "@mui/icons-material/Plumbing";
import PrecisionManufacturingIcon from "@mui/icons-material/PrecisionManufacturing";
import SailingIcon from "@mui/icons-material/Sailing";
import ShowerIcon from "@mui/icons-material/Shower";
import StorefrontIcon from "@mui/icons-material/Storefront";
import WaterDropIcon from "@mui/icons-material/WaterDrop";
import WcIcon from "@mui/icons-material/Wc";
import Box from "@mui/material/Box";
import Divider from "@mui/material/Divider";
import type { SvgIconProps } from "@mui/material/SvgIcon";
import Typography from "@mui/material/Typography";
import type { ContributingRecord } from "@openmapx/mobility-core/contributors";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ComponentType } from "react";
import { SectionAttribution } from "@/components/ui/SectionAttribution";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { PanelSectionTitle } from "../shared/PanelSectionTitle";

interface HarborSurroundings extends ContributingRecord {
  facilities: HarborFacility[];
}

const FACILITY_ICONS: Record<HarborFacility, ComponentType<SvgIconProps>> = {
  guestBerth: AnchorIcon,
  fuel: LocalGasStationIcon,
  water: WaterDropIcon,
  electricity: BoltIcon,
  toilets: WcIcon,
  showers: ShowerIcon,
  laundry: LocalLaundryServiceIcon,
  sewage: PlumbingIcon,
  slipway: DirectionsBoatIcon,
  crane: PrecisionManufacturingIcon,
  repair: BuildIcon,
  sailmaker: SailingIcon,
  supplies: StorefrontIcon,
};

/** What boats find around a harbour. Shows nothing where nothing is mapped. */
export function PlaceHarborFacilities({ lat, lng }: { lat: number; lng: number }) {
  const t = useTranslations("nautical");
  const env = useEnv();
  const { data } = useQuery<HarborSurroundings>({
    queryKey: ["harbor-facilities", env.apiUrl, lat, lng],
    queryFn: async ({ signal }) => {
      const url = `${env.apiUrl.replace(/\/$/, "")}/api/integrations/overlay-nautical/harbor-facilities?lat=${lat}&lng=${lng}`;
      const r = await fetch(url, { signal });
      if (!r.ok) throw new Error("harbor fetch failed");
      return (await r.json()) as HarborSurroundings;
    },
    retry: false,
  });

  // An answer kept from another version may name something this one does not know.
  const facilities = data?.facilities.filter((facility) => facility in FACILITY_ICONS) ?? [];
  if (facilities.length === 0) return null;

  return (
    <Box>
      <Divider sx={{ mx: 2, my: 1 }} />
      <Box sx={{ px: 2, py: 1 }}>
        <PanelSectionTitle icon={<AnchorIcon />}>{t("harborFacilitiesTitle")}</PanelSectionTitle>
        <Box
          component="ul"
          sx={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))",
            rowGap: 0.75,
            columnGap: 1,
            listStyle: "none",
            m: 0,
            p: 0,
          }}
        >
          {facilities.map((facility) => {
            const Icon = FACILITY_ICONS[facility];
            return (
              <Box
                component="li"
                key={facility}
                sx={{ display: "flex", alignItems: "center", gap: 0.75 }}
              >
                <Icon fontSize="small" sx={{ color: "text.secondary" }} />
                <Typography component="span" variant="body2">
                  {t(`facilities.${facility}`)}
                </Typography>
              </Box>
            );
          })}
        </Box>

        <SectionAttribution attributions={data?.contributors ?? []} />
      </Box>
    </Box>
  );
}
