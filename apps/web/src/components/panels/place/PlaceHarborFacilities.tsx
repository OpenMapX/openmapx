"use client";

import AnchorIcon from "@mui/icons-material/Anchor";
import BoltIcon from "@mui/icons-material/Bolt";
import BuildIcon from "@mui/icons-material/Build";
import LocalGasStationIcon from "@mui/icons-material/LocalGasStation";
import LocalLaundryServiceIcon from "@mui/icons-material/LocalLaundryService";
import ShowerIcon from "@mui/icons-material/Shower";
import WaterDropIcon from "@mui/icons-material/WaterDrop";
import WcIcon from "@mui/icons-material/Wc";
import Box from "@mui/material/Box";
import Divider from "@mui/material/Divider";
import Typography from "@mui/material/Typography";
import type { ContributingRecord } from "@openmapx/mobility-core/contributors";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ReactElement } from "react";
import { SectionAttribution } from "@/components/ui/SectionAttribution";
import { useEnv } from "@/integration-api/runtime/EnvProvider";

interface HarborFacility {
  osmId: string;
  seamarkType: string;
  name?: string;
  lat: number;
  lng: number;
  tags: Record<string, string>;
}

interface HarborSurroundings extends ContributingRecord {
  facilities: HarborFacility[];
}

/**
 * Map facility types — `seamark:type` for OSM nodes, plus a few generic
 * amenity facets the Overpass query pulls in.
 */
const FACILITY_PRESENTATION: Record<
  string,
  { icon: ReactElement; labelKey: string; rank: number }
> = {
  bunker_station: {
    icon: <LocalGasStationIcon fontSize="small" />,
    labelKey: "facilityBunker",
    rank: 0,
  },
  small_craft_facility: {
    icon: <AnchorIcon fontSize="small" />,
    labelKey: "facilitySmallCraft",
    rank: 1,
  },
  berth: { icon: <AnchorIcon fontSize="small" />, labelKey: "facilityBerth", rank: 2 },
  mooring: { icon: <AnchorIcon fontSize="small" />, labelKey: "facilityMooring", rank: 3 },
};

function summarizeFacilityTags(
  tags: Record<string, string>,
  t: ReturnType<typeof useTranslations>,
): { icon: ReactElement; label: string } | null {
  if (tags.amenity === "fuel" || tags["seamark:type"] === "bunker_station") {
    return { icon: <LocalGasStationIcon fontSize="small" />, label: t("facilityFuel") };
  }
  if (tags["service:water"] === "yes" || tags.drinking_water === "yes") {
    return { icon: <WaterDropIcon fontSize="small" />, label: t("facilityWater") };
  }
  if (tags["service:electricity"] === "yes") {
    return { icon: <BoltIcon fontSize="small" />, label: t("facilityElectricity") };
  }
  if (tags.amenity === "shower") {
    return { icon: <ShowerIcon fontSize="small" />, label: t("facilityShower") };
  }
  if (tags.amenity === "laundry") {
    return { icon: <LocalLaundryServiceIcon fontSize="small" />, label: t("facilityLaundry") };
  }
  if (tags.amenity === "toilets") {
    return { icon: <WcIcon fontSize="small" />, label: t("facilityToilets") };
  }
  if (tags.craft === "boatbuilder" || tags.shop === "boat") {
    return { icon: <BuildIcon fontSize="small" />, label: t("facilityRepair") };
  }
  return null;
}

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

  const facilityRows = (() => {
    if (!data) return [] as Array<{ key: string; icon: ReactElement; label: string }>;
    const map = new Map<string, { icon: ReactElement; label: string }>();
    for (const f of data.facilities) {
      const presentation = FACILITY_PRESENTATION[f.seamarkType];
      if (presentation) {
        map.set(presentation.labelKey, {
          icon: presentation.icon,
          label: t(presentation.labelKey),
        });
      }
      const tagSummary = summarizeFacilityTags(f.tags, t);
      if (tagSummary) {
        map.set(tagSummary.label, tagSummary);
      }
    }
    return Array.from(map.entries()).map(([key, value]) => ({
      key,
      icon: value.icon,
      label: value.label,
    }));
  })();

  if (facilityRows.length === 0) return null;

  return (
    <Box>
      <Divider sx={{ mx: 2, my: 1 }} />
      <Box sx={{ px: 2, py: 1 }}>
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, mb: 1 }}>
          <AnchorIcon fontSize="small" sx={{ color: "primary.main" }} />
          <Typography component="p" variant="subtitle2">
            {t("harborFacilitiesTitle")}
          </Typography>
        </Box>

        <Box
          sx={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(110px, 1fr))",
            rowGap: 0.75,
            columnGap: 1,
          }}
        >
          {facilityRows.map((row) => (
            <Box key={row.key} sx={{ display: "flex", alignItems: "center", gap: 0.75 }}>
              <Box sx={{ color: "text.secondary", display: "flex" }}>{row.icon}</Box>
              <Typography component="p" variant="caption" sx={{ color: "text.primary" }}>
                {row.label}
              </Typography>
            </Box>
          ))}
        </Box>

        <SectionAttribution attributions={data?.contributors ?? []} />
      </Box>
    </Box>
  );
}
