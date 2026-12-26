"use client";

import CloseIcon from "@mui/icons-material/Close";
import LayersIcon from "@mui/icons-material/Layers";
import Chip from "@mui/material/Chip";
import {
  PANEL,
  useImportedGeometryStore,
  useNavigationStore,
  useSidebarStore,
} from "@openmapx/core";
import { useMemo } from "react";
import { floatingChipSx } from "@/components/search/floatingChipSx";
import { importedTracks } from "@/lib/importedTracks";

/**
 * Floating chip shown while an imported GPX/GeoJSON/KML overlay is on the map —
 * names the file, leads to its tracks and lets the user clear the overlay.
 */
export function ImportedGeometryBanner() {
  const imported = useImportedGeometryStore((s) => s.imported);
  const clearImported = useImportedGeometryStore((s) => s.clearImported);

  const panelOpen = useSidebarStore((s) => s.activeSidebarId === PANEL.IMPORTED);
  const hasTracks = useMemo(() => !!imported && importedTracks(imported).length > 0, [imported]);

  // Its panel would close the directions the guidance returns to.
  const navigating = useNavigationStore((s) => s.status !== "idle");

  if (!imported || panelOpen) return null;

  const openTracks = () => useSidebarStore.getState().openSidebar(PANEL.IMPORTED);

  return (
    <Chip
      icon={<LayersIcon />}
      label={imported.name}
      onClick={hasTracks && !navigating ? openTracks : undefined}
      onDelete={clearImported}
      deleteIcon={<CloseIcon />}
      variant="outlined"
      sx={{
        ...floatingChipSx(false, "action"),
        position: "absolute",
        bottom: "calc(24px + var(--omx-safe-bottom))",
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: 10,
        maxWidth: "min(90vw, 360px)",
        "& .MuiChip-label": { overflow: "hidden", textOverflow: "ellipsis" },
      }}
    />
  );
}
