"use client";

import SearchIcon from "@mui/icons-material/Search";
import Chip from "@mui/material/Chip";
import {
  useCategorySearchStore,
  useDataSourceStore,
  useDataSources,
  usePlaceStore,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useMemo } from "react";
import { CHIP_ROW_END, floatingChipSx } from "@/components/search/floatingChipSx";
import { useMap } from "@/integration-api/map/MapContext";
import { PANEL_WIDTH, SEARCH_BAR_INSET, topInset } from "@/lib/layout";

// Floating card: sidebar(400) + gap(24) + card(376) = 800px from left edge
const FLOATING_CARD_RIGHT_EDGE = 800;

export function SearchInAreaChip() {
  const t = useTranslations("search");
  const activeCategory = useCategorySearchStore((s) => s.activeCategory);
  const autoRefresh = useCategorySearchStore((s) => s.autoRefresh);
  const categoryMoved = useCategorySearchStore((s) => s.mapMoved);
  const setCategorySearchBbox = useCategorySearchStore((s) => s.setSearchBbox);
  const setCategoryMapMoved = useCategorySearchStore((s) => s.setMapMoved);
  const mode = useCategorySearchStore((s) => s.mode);
  const anchor = useCategorySearchStore((s) => s.anchor);
  const isViewportText = mode === "text" && anchor === null;
  const hasSelectedPlace = usePlaceStore((s) => s.selectedPlace !== null);
  const activeSource = useDataSourceStore((s) => s.activeSource);
  const dsMapMoved = useDataSourceStore((s) => s.mapMoved);
  const viewportZoom = useDataSourceStore((s) => s.viewportZoom);
  const setDsSearchBbox = useDataSourceStore((s) => s.setSearchBbox);
  const setDsMapMoved = useDataSourceStore((s) => s.setMapMoved);
  const { data: sourcesData } = useDataSources();
  const { mapRef } = useMap();

  const activeMinZoom = useMemo(() => {
    if (!activeSource || !sourcesData?.sources) return 0;
    return sourcesData.sources.find((s) => s.id === activeSource)?.minZoom ?? 0;
  }, [activeSource, sourcesData]);

  const floatingCardOpen = (activeCategory !== null || isViewportText) && hasSelectedPlace;

  // Show when a category search, a viewport text search, or a data source is
  // active and the map has moved.
  const showForCategory =
    (activeCategory !== null || isViewportText) && categoryMoved && !autoRefresh;
  const showForDataSource = activeSource !== null && dsMapMoved && viewportZoom >= activeMinZoom;

  if (!showForCategory && !showForDataSource) return null;

  const handleClick = () => {
    const map = mapRef.current;
    if (!map) return;
    const b = map.getBounds();
    const bbox = {
      west: b.getWest(),
      south: b.getSouth(),
      east: b.getEast(),
      north: b.getNorth(),
    };

    if (showForCategory) {
      setCategorySearchBbox(bbox);
      setCategoryMapMoved(false);
    }

    if (showForDataSource) {
      setDsSearchBbox(bbox);
      setDsMapMoved(false);
    }
  };

  return (
    <Chip
      label={t("searchInArea")}
      icon={<SearchIcon fontSize="inline" sx={{ color: "inherit !important" }} />}
      onClick={handleClick}
      variant="outlined"
      sx={{
        ...floatingChipSx(false, "action"),
        position: "absolute",
        // 8px below the category chips row.
        top: {
          xs: topInset(SEARCH_BAR_INSET, CHIP_ROW_END.xs + 8),
          sm: topInset(SEARCH_BAR_INSET, CHIP_ROW_END.sm + 8),
        },
        // When the floating card is open, center in the remaining map area to its right.
        // Remaining area: FLOATING_CARD_RIGHT_EDGE → 100vw, center = (edge + 100%) / 2
        left: {
          xs: "50%",
          sm: floatingCardOpen
            ? `calc(${FLOATING_CARD_RIGHT_EDGE / 2}px + 50%)`
            : `calc(${PANEL_WIDTH / 2}px + 50%)`,
        },
        transform: "translateX(-50%)",
        zIndex: 10,
      }}
    />
  );
}
