"use client";

import ChevronLeftIcon from "@mui/icons-material/ChevronLeft";
import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import HomeIcon from "@mui/icons-material/Home";
import WorkIcon from "@mui/icons-material/Work";
import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import IconButton from "@mui/material/IconButton";
import { useTheme } from "@mui/material/styles";
import useMediaQuery from "@mui/material/useMediaQuery";
import type { CategoryDefinition, CategoryId } from "@openmapx/core";
import {
  CATEGORY_DEFINITIONS,
  PANEL,
  useCategorySearchStore,
  useDataSourceStore,
  useDataSources,
  useDirectionsStore,
  useLabeledPlaces,
  useMapStore,
  usePlaceStore,
  useSearchStore,
  useSidebarStore,
} from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { useTranslations } from "next-intl";
import { useCallback, useRef, useState } from "react";
import { homeAndWork, openLabeledPlace } from "@/components/panels/saved/openLabeledPlace";
import { useMap } from "@/integration-api/map/MapContext";
import { transitionFor } from "@/integration-api/runtime/theme";
import { useMeasuredMapObstruction } from "@/lib/mapObstructions";
import { OFFLINE_CATEGORIES } from "@/lib/offlineSearch";
import { prefersReducedMotion } from "@/lib/reducedMotion";
import { useCategoryName, useSearchCategoryName } from "@/lib/useCategoryNames";
import { FINE_POINTER_QUERY } from "@/lib/useFinePointer";
import { useNetworkStatus } from "@/lib/useNetworkStatus";
import { FLOATING_CHIP_HEIGHT, floatingChipSx, floatingToolbarSx } from "./floatingChipSx";
import { useHorizontalScrollEdges } from "./useHorizontalScrollEdges";

const FINE_POINTER = `@media ${FINE_POINTER_QUERY}`;
const TOUCH_FADE = 24;
/** Wide enough to fade the chips out behind an arrow. */
const ARROW_FADE = FLOATING_CHIP_HEIGHT + 16;
/** Share of the visible row one arrow click scrolls, leaving a chip in view for context. */
const PAGE_FRACTION = 0.8;

type SourceChip = { id: string; categoryChipLabel: string };
type DiscoveryChip =
  { kind: "category"; category: CategoryDefinition } | { kind: "source"; source: SourceChip };

const FIRST_CATEGORY_IDS = ["restaurants", "hotels", "transit", "activities"] as const;
const TRANSPORT_SOURCE_IDS = [
  "bike-sharing",
  "scooter-sharing",
  "car-sharing",
  "parking",
  "ev-charging",
  "fuel",
] as const;

function discoveryChips(
  sources: SourceChip[],
  definitions: readonly CategoryDefinition[],
): DiscoveryChip[] {
  const categories = definitions.filter((category) => category.showInChipBar);
  const categoryById = new Map(categories.map((category) => [category.id, category]));
  const sourceById = new Map<string, SourceChip>();
  for (const source of sources) {
    const existing = sourceById.get(source.id);
    if (!existing || source.categoryChipLabel.localeCompare(existing.categoryChipLabel) < 0) {
      sourceById.set(source.id, source);
    }
  }

  const ordered: DiscoveryChip[] = [];
  for (const id of FIRST_CATEGORY_IDS) {
    const category = categoryById.get(id);
    if (category) ordered.push({ kind: "category", category });
  }
  for (const id of TRANSPORT_SOURCE_IDS) {
    const source = sourceById.get(id);
    if (source) ordered.push({ kind: "source", source });
  }
  for (const category of categories) {
    if (!FIRST_CATEGORY_IDS.some((id) => id === category.id)) {
      ordered.push({ kind: "category", category });
    }
  }
  for (const source of [...sourceById.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    if (!TRANSPORT_SOURCE_IDS.some((id) => id === source.id)) {
      ordered.push({ kind: "source", source });
    }
  }
  return ordered;
}

function SvgIcon({ path, size = 16 }: { path: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      role="img"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}

export function CategoryChips() {
  const t = useTranslations("search");
  const tSaved = useTranslations("saved");
  // Home and Work lead the row once set, a tap away as in native map apps.
  const { data: labels } = useLabeledPlaces();
  const { flyTo } = useMap();
  const labelChips = homeAndWork(labels);
  const activeCategory = useCategorySearchStore((s) => s.activeCategory);
  const textSearchActive = useCategorySearchStore((s) => s.mode === "text");
  const directionsOpen = useDirectionsStore((s) => s.isOpen);
  const zoomedOut = useMapStore((s) => s.zoom < 9);
  const activeSource = useDataSourceStore((s) => s.activeSource);
  const { data: sourcesData } = useDataSources();
  const { online } = useNetworkStatus();
  const registry = useIntegrationRegistry();
  const categoryName = useCategoryName();
  const searchCategoryName = useSearchCategoryName();
  const integrationOf = (sourceId: string) =>
    registry.getAll().find((i) => i.frontend?.searchCategory?.id === sourceId);
  // A data source can stay out of the bar (shown elsewhere, such as in an
  // overlay) while search still finds it.
  const chipBarSources = (sourcesData?.sources ?? []).filter(
    (source) => integrationOf(source.id)?.frontend?.searchCategory?.showInChipBar !== false,
  );
  // Without a connection only what the downloaded maps show can be found.
  const chips = online
    ? discoveryChips(chipBarSources, CATEGORY_DEFINITIONS)
    : discoveryChips([], OFFLINE_CATEGORIES);

  const handleSourceClick = useCallback((sourceId: string, label: string, isActive: boolean) => {
    const { toggleSource } = useDataSourceStore.getState();
    const { setQuery } = useSearchStore.getState();
    if (isActive) {
      toggleSource(sourceId);
      setQuery("");
      useSidebarStore.getState().closeSidebar();
    } else {
      useCategorySearchStore.getState().clearCategory();
      toggleSource(sourceId);
      setQuery(label);
      useSidebarStore.getState().openSidebar(PANEL.DATASOURCE);
    }
  }, []);

  const handleCategoryClick = useCallback((catId: CategoryId, label: string, isActive: boolean) => {
    const { clearCategory, setActiveCategory } = useCategorySearchStore.getState();
    const { setQuery } = useSearchStore.getState();
    if (isActive) {
      clearCategory();
      setQuery("");
      useSidebarStore.getState().closeSidebar();
    } else {
      useDataSourceStore.getState().setActiveSource(null);
      setActiveCategory(catId);
      setQuery(label);
      useSidebarStore.getState().openSidebar(PANEL.CATEGORY);
    }
  }, []);

  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down("sm"));
  const hasSelectedPlace = usePlaceStore((s) => s.selectedPlace !== null);
  const sidebarOpen = useSidebarStore((s) => s.activeSidebarId !== null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [chipsEl, setChipsEl] = useState<HTMLDivElement | null>(null);
  const { canScrollLeft, canScrollRight } = useHorizontalScrollEdges(chipsEl);

  // Stable identity: an inline arrow would detach and re-attach the row on
  // every render, costing an extra pass through the measured registration.
  const setRowRef = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el;
    setChipsEl(el);
  }, []);

  const scrollByPage = (direction: -1 | 1) => {
    const el = scrollRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    let target = el.scrollLeft + direction * el.clientWidth * PAGE_FRACTION;
    // Go all the way rather than leave a sliver that would take a click of its own.
    const sliver = el.clientWidth * (1 - PAGE_FRACTION);
    if (target > max - sliver) target = max;
    if (target < sliver) target = 0;
    el.scrollTo({ left: target, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  };

  // A phone's place sheet takes over the screen below the search bar, which
  // then names the place; the chips would only stand between the two.
  const placeSheetOpen = isMobile && sidebarOpen && hasSelectedPlace;
  const hidden =
    directionsOpen || activeCategory || activeSource || textSearchActive || placeSheetOpen;

  // The chip row only lies across the map on mobile; on desktop it floats in
  // the margin beside the rail, whose own inset already frames the camera clear
  // of that side. Zoomed out the row is faded rather than unmounted, so it is
  // still measurable while covering nothing. Registered above the early return
  // so the hook runs on every render — the value, not the call site, decides
  // whether anything registers.
  useMeasuredMapObstruction("category-chips", "top", isMobile && !zoomedOut ? chipsEl : null);

  if (hidden) return null;

  // Each edge fades only while more chips lie beyond it. Where an arrow sits
  // on the edge the fade widens so the chips don't show through behind it.
  const edgeMask = (fade: number) => {
    const left = canScrollLeft ? `transparent, black ${fade}px` : "black, black 0px";
    const right = canScrollRight
      ? `black calc(100% - ${fade}px), transparent`
      : "black 100%, black";
    return `linear-gradient(to right, ${left}, ${right})`;
  };
  const touchMask = edgeMask(TOUCH_FADE);
  const arrowMask = edgeMask(ARROW_FADE);

  const arrowSx = (side: "left" | "right") => ({
    position: "absolute",
    top: "50%",
    [side]: 0,
    transform: "translateY(-50%)",
    // Same height as the chips, and round like their ends.
    width: FLOATING_CHIP_HEIGHT,
    height: FLOATING_CHIP_HEIGHT,
    minWidth: FLOATING_CHIP_HEIGHT,
    minHeight: FLOATING_CHIP_HEIGHT,
    bgcolor: "background.paper",
    border: "1px solid var(--omx-chip-border)",
    boxShadow: 1,
    "&:hover": { bgcolor: "var(--omx-chip-hover)" },
    display: "none",
    [FINE_POINTER]: { display: "inline-flex" },
  });

  const chipSx = (isActive: boolean) => floatingChipSx(isActive, "category");

  const chipIcon = (iconPath: string | undefined): React.ReactElement | undefined =>
    iconPath ? (
      <Box sx={{ display: "flex", alignItems: "center", color: "inherit !important" }}>
        <SvgIcon path={iconPath} />
      </Box>
    ) : undefined;

  return (
    <Box
      inert={zoomedOut}
      sx={{
        ...floatingToolbarSx,
        px: 0,
        py: 0,
        opacity: zoomedOut ? 0 : 1,
        pointerEvents: zoomedOut ? "none" : "auto",
        transition: transitionFor("opacity"),
      }}
    >
      <Box
        ref={setRowRef}
        sx={{
          flex: 1,
          minWidth: 0,
          px: floatingToolbarSx.px,
          py: floatingToolbarSx.py,
          overflowX: "auto",
          overflowY: "hidden",
          scrollbarWidth: "none",
          "&::-webkit-scrollbar": { display: "none" },
          maskImage: touchMask,
          WebkitMaskImage: touchMask,
          [FINE_POINTER]: { maskImage: arrowMask, WebkitMaskImage: arrowMask },
        }}
      >
        {/* Sized to its chips, so the resize observer sees late chips arrive. */}
        <Box sx={{ display: "flex", gap: 1, width: "max-content" }}>
          {labelChips.map(({ key, label }) => {
            const Icon = key === "home" ? HomeIcon : WorkIcon;
            return (
              <Chip
                key={`label:${key}`}
                icon={<Icon fontSize="small" />}
                label={tSaved(key)}
                onClick={() => openLabeledPlace(label, flyTo)}
                variant="outlined"
                sx={chipSx(false)}
              />
            );
          })}
          {chips.map((chip) => {
            if (chip.kind === "source") {
              const { source } = chip;
              const isActive = activeSource === source.id;
              const integration = integrationOf(source.id);
              const label = integration
                ? searchCategoryName(integration)
                : source.categoryChipLabel;
              return (
                <Chip
                  key={`source:${source.id}`}
                  icon={chipIcon(integration?.frontend?.searchCategory?.iconPath)}
                  label={label}
                  onClick={() => handleSourceClick(source.id, label, isActive)}
                  aria-pressed={isActive}
                  variant={isActive ? "filled" : "outlined"}
                  color={isActive ? "primary" : "default"}
                  sx={chipSx(isActive)}
                />
              );
            }
            const { category } = chip;
            const isActive = activeCategory === category.id;
            const label = categoryName(category.id);
            return (
              <Chip
                key={`category:${category.id}`}
                label={label}
                icon={chipIcon(category.iconPath)}
                onClick={() => handleCategoryClick(category.id, label, isActive)}
                aria-pressed={isActive}
                variant={isActive ? "filled" : "outlined"}
                sx={chipSx(isActive)}
              />
            );
          })}
        </Box>
      </Box>
      {/* A mouse can't swipe the row, so pointer devices get arrows; touch
        screens keep the fade alone. Out of the tab order: keyboard users reach
        every chip by tabbing, which scrolls it into view. */}
      {canScrollLeft && (
        <IconButton
          size="small"
          tabIndex={-1}
          aria-label={t("scrollCategoriesLeft")}
          onClick={() => scrollByPage(-1)}
          sx={arrowSx("left")}
        >
          <ChevronLeftIcon fontSize="small" />
        </IconButton>
      )}
      {canScrollRight && (
        <IconButton
          size="small"
          tabIndex={-1}
          aria-label={t("scrollCategoriesRight")}
          onClick={() => scrollByPage(1)}
          sx={arrowSx("right")}
        >
          <ChevronRightIcon fontSize="small" />
        </IconButton>
      )}
    </Box>
  );
}
