"use client";

import { useEffect } from "react";
import { registerMapClickMode } from "@/integration-api/runtime/mapClickModes";
import { CrowdApproachPrompt } from "./CrowdApproachPrompt";
import { ReportDialog } from "./ReportDialog";
import { useCrowdReportStore } from "./store";

/**
 * The approach prompt and the report dialog, mounted with the map layers so
 * the prompt sits in the map box and reads the shared nav incident resource.
 * While the user picks a report location, the next map click places it.
 */
export default function CrowdReportsLayer() {
  useEffect(
    () =>
      registerMapClickMode("crowd-reports", {
        isActive: () => useCrowdReportStore.getState().picking,
        onPick: (lngLat) => useCrowdReportStore.getState().setLocation(lngLat),
      }),
    [],
  );

  return (
    <>
      <CrowdApproachPrompt />
      <ReportDialog />
    </>
  );
}
