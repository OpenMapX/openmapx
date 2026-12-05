"use client";

import ReportProblemOutlinedIcon from "@mui/icons-material/ReportProblemOutlined";
import { MapControlButton } from "@/integration-api/components/MapControlButton";
import { useMap } from "@/integration-api/map/MapContext";
import { useIntegrationTranslations } from "@/integration-api/runtime/useIntegrationTranslations";
import { useCrowdReportStore } from "./store";

/**
 * The "report a condition" button in the map controls stack. Opens the report
 * dialog pre-seeded with the current map center; the dialog offers "pick on
 * map" and severity from there.
 */
export function ReportFab() {
  const t = useIntegrationTranslations();
  const { mapRef } = useMap();
  const openDialog = useCrowdReportStore((s) => s.openDialog);

  const handleClick = () => {
    const center = mapRef.current?.getCenter();
    openDialog(center ? [center.lng, center.lat] : null);
  };

  return (
    <MapControlButton label={t("reportButton")} onClick={handleClick}>
      {/* Amber — a warm cue that stands out from the brand-tinted
          controls around it. */}
      <ReportProblemOutlinedIcon sx={{ fontSize: 18, color: "#f9a825" }} />
    </MapControlButton>
  );
}
