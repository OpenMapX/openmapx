"use client";

import AccessTimeIcon from "@mui/icons-material/AccessTime";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import TuneIcon from "@mui/icons-material/Tune";
import Badge from "@mui/material/Badge";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import Divider from "@mui/material/Divider";
import Paper from "@mui/material/Paper";
import Radio from "@mui/material/Radio";
import type { SxProps, Theme } from "@mui/material/styles";
import { useTheme } from "@mui/material/styles";
import Typography from "@mui/material/Typography";
import useMediaQuery from "@mui/material/useMediaQuery";
import type { OpeningHoursFilter } from "@openmapx/core";
import {
  AD_HOC_CATEGORY_ID,
  brandOptions,
  CATEGORY_FACETS,
  type CategoryFacet,
  facetOptions,
  facetsForCategory,
  HOURS_FILTER_CATEGORY_IDS,
  isTagValueFacet,
  removeFilterPredicate,
  useCategoryFacetStore,
  useCategorySearchStore,
  useDataSourceStore,
  useNlpSearchStore,
  useOpeningHoursStore,
} from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import Popover from "@/components/ui/Popover";
import { BRAND, RADIUS, transitionFor } from "@/integration-api/runtime/theme";
import { useMeasuredMapObstruction } from "@/lib/mapObstructions";
import { useExploreResultsAnywhere } from "@/lib/useExploreResultsAnywhere";
import { useOsmValueLabel } from "@/lib/useOsmValueLabel";
import { CategoryFiltersPanel } from "./CategoryFiltersPanel";
import { floatingChipSx, floatingToolbarSx } from "./floatingChipSx";
import { NlpUnmappedNotice } from "./NlpFilterChips";

// Recognized OSM attribute keys (base form). A small model sometimes echoes
// these into `unmapped_attributes` instead of leaving them out. They aren't
// genuinely "unmapped", so they're stripped from the notice.
const KNOWN_OSM_ATTRIBUTE_KEYS = new Set([
  "outdoor_seating",
  "wheelchair",
  "internet_access",
  "cuisine",
  "diet",
  "takeaway",
  "delivery",
  "drive_through",
  "smoking",
  "dog",
  "fee",
  "payment",
  "live_music",
  "organic",
  "distance",
]);

// Display order: Mon–Sun; JS day indices
const DAYS: { key: string; idx: number }[] = [
  { key: "monday", idx: 1 },
  { key: "tuesday", idx: 2 },
  { key: "wednesday", idx: 3 },
  { key: "thursday", idx: 4 },
  { key: "friday", idx: 5 },
  { key: "saturday", idx: 6 },
  { key: "sunday", idx: 0 },
];

/** The short name of a JS day index; 7 January 2024 was a Sunday. */
function shortDay(day: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
    Date.UTC(2024, 0, 7 + day),
  );
}

function chipLabel(
  filter: OpeningHoursFilter,
  openAtDay: number | null,
  openAtHour: number | null,
  t: (key: string) => string,
  locale: string,
): string {
  if (filter === "open_now") return t("openNow");
  if (filter === "open_24h") return t("open24h");
  if (filter === "open_at") {
    const d = openAtDay !== null ? shortDay(openAtDay, locale) : null;
    const h = openAtHour !== null ? `${String(openAtHour).padStart(2, "0")}:00` : null;
    if (d && h) return `${d} ${h}`;
    if (d) return d;
    if (h) return h;
  }
  return t("openingTimes");
}

const HOUR_OPTIONS: { value: number | null }[] = [
  { value: null },
  ...Array.from({ length: 24 }, (_, h) => ({ value: h })),
];

// Shared styling for the standalone toggle chips (fuel "Open now",
// wheelchair). The opening-times chip reuses the same look since it also
// carries a dropdown affordance.
const toggleChipSx = (active: boolean): SxProps<Theme> => floatingChipSx(active, "toggle");

function predicateAttributeLabel(
  key: string,
  t: (key: string, values?: Record<string, string>) => string,
): string | null {
  switch (key) {
    case "wheelchair":
      return t("predicateWheelchair");
    case "internet_access":
      return t("predicateInternetAccess");
    case "diet":
      return t("predicateDiet");
    case "drive_through":
      return t("predicateDriveThrough");
    case "smoking":
      return t("predicateSmoking");
    case "dog":
      return t("predicateDogs");
    case "fee":
      return t("predicateFee");
    case "payment":
      return t("predicatePayment");
    case "live_music":
      return t("predicateLiveMusic");
    case "organic":
      return t("predicateOrganic");
    case "distance":
      return t("predicateDistance");
    default: {
      const facet = CATEGORY_FACETS.find((candidate) => candidate.tag === key);
      return facet ? t(facet.id) : null;
    }
  }
}

function predicateChipLabel(
  pred: { key: string; op?: string; value?: string },
  exclude: boolean,
  t: (key: string, values?: Record<string, string>) => string,
  osmLabel: ReturnType<typeof useOsmValueLabel>,
): string {
  const facet = CATEGORY_FACETS.find((candidate) => candidate.tag === pred.key);
  const namedAttribute = predicateAttributeLabel(pred.key, t);
  const attribute = namedAttribute
    ? namedAttribute
    : pred.key
        .replaceAll("_", " ")
        .replaceAll(":", " ")
        .replace(/^./, (c) => c.toUpperCase());

  if (pred.op === "exists") {
    const summary = exclude
      ? t("predicateTagAbsent", { label: attribute })
      : t("predicateTagPresent", { label: attribute });
    return namedAttribute
      ? summary
      : t("predicateTechnical", { summary, detail: `${pred.key}${exclude ? " !" : " "}exists` });
  }

  const value = pred.value ?? "";
  if (pred.op === "~") {
    const summary = exclude
      ? t("predicateNotMatches", { label: attribute, value })
      : t("predicateMatches", { label: attribute, value });
    return t("predicateTechnical", {
      summary,
      detail: `${pred.key}${exclude ? "!~" : "~"}${value}`,
    });
  }

  if (
    !exclude &&
    facet?.type === "toggle" &&
    facet.matchValues?.includes(value) &&
    (facet.id !== "wifi" || value === "wlan") &&
    (facet.id !== "wheelchairAccessible" || value !== "limited")
  ) {
    return t(facet.id);
  }

  const shown = facet && isTagValueFacet(facet) ? osmLabel(facet.id, value) : value;
  const summary = exclude
    ? t("predicateExcludeValue", { label: attribute, value: shown })
    : t("predicateValue", { label: attribute, value: shown });
  return t("predicateTechnical", {
    summary,
    detail: `${pred.key}${exclude ? "!=" : "="}${value}`,
  });
}

function PickerButton({
  label,
  selected,
  onClick,
}: {
  label: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <Box
      component="button"
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      sx={{
        width: "100%",
        px: 1.5,
        py: 0.75,
        border: "1px solid",
        borderColor: selected ? BRAND : "var(--omx-border)",
        borderRadius: RADIUS.full,
        bgcolor: selected ? "var(--omx-hover-bg)" : "transparent",
        color: selected ? BRAND : "text.primary",
        typography: "body2",
        fontWeight: selected ? 600 : 400,
        cursor: "pointer",
        textAlign: "center",
        transition: transitionFor(["border-color", "background"]),
        "&:hover": { borderColor: BRAND, bgcolor: "var(--omx-hover-bg)" },
      }}
    >
      {label}
    </Box>
  );
}

/** A chip that opens the choices of one facet, next to the panel with all of them. */
function ValueFacetChip({
  facet,
  options,
}: {
  facet: CategoryFacet;
  options: Readonly<Record<string, readonly string[]>>;
}) {
  const t = useTranslations("category");
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const active = useCategoryFacetStore((s) => (s.selections[facet.id]?.length ?? 0) > 0);
  return (
    <>
      <Chip
        label={t(facet.id)}
        onClick={(e) => setAnchorEl(e.currentTarget)}
        variant={active ? "filled" : "outlined"}
        sx={{ ...toggleChipSx(active), flexShrink: 0 }}
      />
      <CategoryFiltersPanel
        anchorEl={anchorEl}
        onClose={() => setAnchorEl(null)}
        facets={[facet]}
        valueOptions={options}
        brandOptions={[]}
      />
    </>
  );
}

export function CategoryFilterBar() {
  const locale = useLocale();
  const t = useTranslations("category");
  const osmLabel = useOsmValueLabel();
  const tc = useTranslations("common");
  const activeCategory = useCategorySearchStore((s) => s.activeCategory);
  const mode = useCategorySearchStore((s) => s.mode);
  const textQuery = useCategorySearchStore((s) => s.textQuery);
  const { openingHoursFilter, openAtDay, openAtHour, setOpeningHoursFilter, setOpenAtFilter } =
    useOpeningHoursStore(
      useShallow((s) => ({
        openingHoursFilter: s.openingHoursFilter,
        openAtDay: s.openAtDay,
        openAtHour: s.openAtHour,
        setOpeningHoursFilter: s.setOpeningHoursFilter,
        setOpenAtFilter: s.setOpenAtFilter,
      })),
    );
  const facetSelections = useCategoryFacetStore((s) => s.selections);
  const toggleFacet = useCategoryFacetStore((s) => s.toggleFacet);
  const setMultiFacet = useCategoryFacetStore((s) => s.setMultiFacet);
  const activeSource = useDataSourceStore((s) => s.activeSource);
  // NLP search: surface attributes that couldn't be mapped to a structured
  // filter (e.g. "best", "instagrammable") so the user knows they aren't
  // narrowing the results.
  const isNlpActive = useNlpSearchStore((s) => s.isNlpActive);
  const nlpRawUnmapped = useNlpSearchStore((s) => s.intent?.unmapped_attributes);
  const nlpIntentFilter = useNlpSearchStore((s) => s.intent?.filter);
  // Keep only genuine free-text qualities ("cozy", "best"): drop anything that
  // is a recognized OSM tag key or already appears as a key/value in the
  // structured filter predicates (small models duplicate/echo the tag vocabulary
  // into unmapped_attributes), and dedupe.
  const nlpUnmapped = useMemo(() => {
    if (!nlpRawUnmapped) return [];
    const mappedTerms = new Set<string>();
    for (const pred of [...(nlpIntentFilter?.require ?? []), ...(nlpIntentFilter?.exclude ?? [])]) {
      mappedTerms.add(pred.key);
      if (pred.value) mappedTerms.add(pred.value);
    }
    return [
      ...new Set(
        nlpRawUnmapped.filter((a) => !mappedTerms.has(a) && !KNOWN_OSM_ATTRIBUTE_KEYS.has(a)),
      ),
    ];
  }, [nlpRawUnmapped, nlpIntentFilter]);
  const unmappedNotice =
    isNlpActive && nlpUnmapped.length > 0 ? <NlpUnmappedNotice attributes={nlpUnmapped} /> : null;

  const adHocFilter = useCategorySearchStore((s) => s.adHocFilter);
  const adHocLabel = useCategorySearchStore((s) => s.adHocLabel);
  const setAdHocFilter = useCategorySearchStore((s) => s.setAdHocFilter);
  const isAdHocMode = activeCategory === AD_HOC_CATEGORY_ID;

  const { rawResults, dominantCategory, device } = useExploreResultsAnywhere();
  // In text mode there is no active category chip: reuse the facets of the
  // category that the results predominantly belong to (e.g. "McDonald's" →
  // restaurants), so a text search shows the same filters as that category.
  const effectiveCategory = activeCategory ?? dominantCategory;

  const valueOpts = useMemo(
    () =>
      Object.fromEntries(
        CATEGORY_FACETS.filter(isTagValueFacet).map((facet) => [
          facet.id,
          facetOptions(facet, rawResults ?? []),
        ]),
      ),
    [rawResults],
  );
  const brandOpts = useMemo(() => brandOptions(rawResults ?? []), [rawResults]);
  const panelFacets = useMemo(() => {
    const applicable = new Set(facetsForCategory(effectiveCategory).map((facet) => facet.id));
    const hasChoice = (facet: CategoryFacet) =>
      facet.id === "brand"
        ? brandOpts.length >= 2
        : !isTagValueFacet(facet) || (valueOpts[facet.id]?.length ?? 0) > 0;
    return CATEGORY_FACETS.filter(
      (facet) =>
        facet.placement === "panel" &&
        ((facetSelections[facet.id]?.length ?? 0) > 0 ||
          ((facet.allCategories || applicable.has(facet.id)) && hasChoice(facet))),
    );
  }, [effectiveCategory, brandOpts.length, valueOpts, facetSelections]);
  const activeFacetCount = panelFacets.filter(
    (f) => (facetSelections[f.id]?.length ?? 0) > 0,
  ).length;
  const activeFacetChips = panelFacets.flatMap((facet) => {
    const values = facetSelections[facet.id] ?? [];
    return values.map((value) => {
      const name =
        facet.id === "brand"
          ? (brandOpts.find((option) => option.qid === value)?.name ?? value)
          : isTagValueFacet(facet)
            ? osmLabel(facet.id, value)
            : t(facet.id);
      const chipText = facet.type === "multi" ? `${t(facet.id)}: ${name}` : name;
      const remove = () => {
        if (facet.type === "toggle") toggleFacet(facet.id);
        else
          setMultiFacet(
            facet.id,
            values.filter((selected) => selected !== value),
          );
      };
      return (
        <Chip
          key={`${facet.id}-${value}`}
          label={chipText}
          onClick={remove}
          onDelete={remove}
          variant="filled"
          sx={{ ...floatingChipSx(true, "toggle"), flexShrink: 0 }}
        />
      );
    });
  });

  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const [panelAnchorEl, setPanelAnchorEl] = useState<HTMLElement | null>(null);
  const [barEl, setBarEl] = useState<HTMLDivElement | null>(null);
  // Pending state: committed only on Apply
  const [pendingMode, setPendingMode] = useState<OpeningHoursFilter>(openingHoursFilter);
  const [pendingDay, setPendingDay] = useState<number | null>(openAtDay);
  const [pendingHour, setPendingHour] = useState<number | null>(openAtHour);

  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down("sm"));
  // Every branch below returns a different root (or none at all), so this sits
  // above them all and follows whichever one is mounted through `barEl`. Mobile
  // only: on desktop the row floats in the margin beside the rail, whose own
  // inset already frames the camera clear of that side.
  useMeasuredMapObstruction("category-filter-bar", "top", isMobile ? barEl : null);

  // Fuel stations (data source): simple "Open now" toggle chip. No brand
  // chips here: selecting a data source calls clearCategory() first, so
  // rawResults (and therefore brandOpts) is always empty for this branch.
  if (activeSource === "fuel") {
    const isFiltered = openingHoursFilter === "open_now";
    return (
      <Box
        ref={setBarEl}
        sx={{ ...floatingToolbarSx, gap: 1, flexWrap: "wrap", pointerEvents: "none" }}
      >
        <Chip
          icon={
            <Box sx={{ display: "flex", alignItems: "center", color: "inherit !important" }}>
              <AccessTimeIcon fontSize="inline" />
            </Box>
          }
          label={t("openNow")}
          aria-pressed={isFiltered}
          onClick={() => setOpeningHoursFilter(isFiltered ? "any" : "open_now")}
          variant={isFiltered ? "filled" : "outlined"}
          sx={toggleChipSx(isFiltered)}
        />
      </Box>
    );
  }

  // Ad-hoc filter mode: show predicate chips (require + exclude) as removable
  // chips so the user can refine the NLP-generated query. Normal facet controls
  // (wheelchair, panel filters) are hidden. They don't apply to ad-hoc QL.
  if (isAdHocMode && adHocFilter) {
    const requireChips = (adHocFilter.require ?? []).map((pred, i) => (
      <Chip
        key={`require-${pred.key}-${pred.op ?? "="}-${pred.value ?? ""}`}
        label={predicateChipLabel(pred, false, t, osmLabel)}
        onDelete={() =>
          setAdHocFilter(removeFilterPredicate(adHocFilter, "require", i), adHocLabel ?? "", {
            preserveSearch: true,
          })
        }
        variant="filled"
        sx={floatingChipSx(true, "toggle")}
      />
    ));
    const excludeChips = (adHocFilter.exclude ?? []).map((pred, i) => (
      <Chip
        key={`exclude-${pred.key}-${pred.op ?? "="}-${pred.value ?? ""}`}
        label={predicateChipLabel(pred, true, t, osmLabel)}
        onDelete={() =>
          setAdHocFilter(removeFilterPredicate(adHocFilter, "exclude", i), adHocLabel ?? "", {
            preserveSearch: true,
          })
        }
        variant="filled"
        sx={floatingChipSx(true, "toggle")}
      />
    ));
    // Brand chips are deliberately omitted here: ad-hoc mode's results are
    // already narrowed server-side by the Overpass QL, but
    // useFilteredCategoryResults only re-applies the hours filter for ad-hoc
    // results, not facets (facet narrowing already happened). Rendering the
    // chip would flip it to "filled" on click without actually filtering
    // anything, and applying facets here would double-filter.
    const hasChips = requireChips.length > 0 || excludeChips.length > 0;
    if (!hasChips && !unmappedNotice) return null;
    return (
      <Box
        ref={setBarEl}
        sx={{ ...floatingToolbarSx, gap: 1, flexWrap: "wrap", pointerEvents: "none" }}
      >
        {requireChips}
        {excludeChips}
        {unmappedNotice && <Box sx={{ flexBasis: "100%" }}>{unmappedNotice}</Box>}
      </Box>
    );
  }

  // Facet selections persist across searches, but they should not render a
  // filter row when no category or usable text query is active.
  if (!activeCategory && !(mode === "text" && textQuery.trim().length >= 2)) return null;
  // The downloaded maps have nothing to filter by.
  if (device) return null;

  const hasHours = !!effectiveCategory && HOURS_FILTER_CATEGORY_IDS.has(effectiveCategory);
  if (!hasHours && panelFacets.length === 0 && !unmappedNotice) return null;
  const isFiltered = openingHoursFilter !== "any";
  const label = chipLabel(openingHoursFilter, openAtDay, openAtHour, t, locale);

  const handleApply = () => {
    if (pendingMode === "open_at") {
      setOpenAtFilter(pendingDay, pendingHour);
    } else {
      setOpeningHoursFilter(pendingMode);
    }
    setAnchorEl(null);
  };

  const handleClear = () => {
    setPendingMode("any");
    setPendingDay(null);
    setPendingHour(null);
    setOpeningHoursFilter("any");
    setAnchorEl(null);
  };

  const radioSx = { color: BRAND, "&.Mui-checked": { color: BRAND }, p: 0.5 };

  return (
    <Box
      ref={setBarEl}
      role="group"
      aria-label={t("filters")}
      sx={{
        ...floatingToolbarSx,
        gap: 1,
        flexWrap: "nowrap",
        overflowX: "auto",
        scrollbarWidth: "none",
        pointerEvents: "auto",
        "&::-webkit-scrollbar": { display: "none" },
      }}
    >
      {panelFacets.length > 0 && (
        <>
          <Chip
            icon={
              <Box sx={{ display: "flex", alignItems: "center", color: "inherit !important" }}>
                <TuneIcon fontSize="inline" />
              </Box>
            }
            label={
              <Badge
                badgeContent={activeFacetCount}
                color="primary"
                sx={{ "& .MuiBadge-badge": { right: -10, top: 2, bgcolor: BRAND } }}
              >
                {t("filters")}
              </Badge>
            }
            onClick={(e) => setPanelAnchorEl(e.currentTarget)}
            variant={activeFacetCount > 0 ? "filled" : "outlined"}
            sx={{ ...toggleChipSx(activeFacetCount > 0), flexShrink: 0 }}
          />
          <CategoryFiltersPanel
            anchorEl={panelAnchorEl}
            onClose={() => setPanelAnchorEl(null)}
            facets={panelFacets}
            valueOptions={valueOpts}
            brandOptions={brandOpts}
          />
        </>
      )}
      {hasHours && (
        <>
          <Chip
            icon={
              <Box sx={{ display: "flex", alignItems: "center", color: "inherit !important" }}>
                <AccessTimeIcon fontSize="inline" />
              </Box>
            }
            label={
              <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
                {label}
                <ExpandMoreIcon
                  fontSize="inline"
                  sx={{
                    transition: transitionFor("transform"),
                    transform: anchorEl ? "rotate(180deg)" : "none",
                  }}
                />
              </Box>
            }
            onClick={(e) => {
              setPendingMode(openingHoursFilter);
              setPendingDay(openAtDay);
              setPendingHour(openAtHour);
              setAnchorEl(e.currentTarget);
            }}
            variant={isFiltered ? "filled" : "outlined"}
            sx={{ ...toggleChipSx(isFiltered), flexShrink: 0 }}
          />
          <Popover
            open={Boolean(anchorEl)}
            anchorEl={anchorEl}
            onClose={() => setAnchorEl(null)}
            anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
            transformOrigin={{ vertical: "top", horizontal: "left" }}
            sx={{ mt: 0.5 }}
          >
            <Paper elevation={3} sx={{ width: 340, display: "flex", flexDirection: "column" }}>
              {/* Top radio group */}
              <Box sx={{ px: 2, pt: 1.5, pb: 1 }}>
                {(
                  [
                    { value: "any", label: t("anyTime") },
                    { value: "open_now", label: t("openNow") },
                    { value: "open_24h", label: t("open24h") },
                  ] as { value: OpeningHoursFilter; label: string }[]
                ).map((opt) => (
                  <Box
                    key={opt.value}
                    component="label"
                    sx={{
                      display: "flex",
                      alignItems: "center",
                      gap: 1,
                      py: 0.75,
                      cursor: "pointer",
                    }}
                  >
                    <Radio
                      checked={pendingMode === opt.value}
                      onChange={() => setPendingMode(opt.value)}
                      size="small"
                      sx={radioSx}
                    />
                    <Typography variant="body1">{opt.label}</Typography>
                  </Box>
                ))}
              </Box>

              <Divider />

              {/* "Open at" option with day + time pickers */}
              <Box sx={{ px: 2, pt: 1, pb: 0.5 }}>
                <Box
                  component="label"
                  sx={{
                    display: "flex",
                    alignItems: "center",
                    gap: 1,
                    py: 0.75,
                    cursor: "pointer",
                  }}
                >
                  <Radio
                    checked={pendingMode === "open_at"}
                    onChange={() => setPendingMode("open_at")}
                    size="small"
                    sx={radioSx}
                  />
                  <Typography variant="body1">{t("openAt")}</Typography>
                </Box>

                {/* Day + Time grid: always visible but dims when mode isn't open_at */}
                <Box
                  sx={{
                    display: "flex",
                    gap: 1,
                    mt: 1,
                    mb: 1,
                    opacity: pendingMode === "open_at" ? 1 : 0.35,
                    pointerEvents: pendingMode === "open_at" ? "auto" : "none",
                  }}
                >
                  {/* Days column */}
                  <Box sx={{ display: "flex", flexDirection: "column", gap: 0.75, width: 130 }}>
                    {DAYS.map((d) => (
                      <PickerButton
                        key={d.idx}
                        label={t(d.key)}
                        selected={pendingDay === d.idx}
                        onClick={() => setPendingDay(pendingDay === d.idx ? null : d.idx)}
                      />
                    ))}
                  </Box>

                  {/* Divider */}
                  <Divider orientation="vertical" flexItem />

                  {/* Time column: scrollable */}
                  <Box
                    sx={{
                      flex: 1,
                      display: "flex",
                      flexDirection: "column",
                      gap: 0.75,
                      maxHeight: 280,
                      overflowY: "auto",
                      pr: 0.5,
                      scrollbarWidth: "thin",
                    }}
                  >
                    {HOUR_OPTIONS.map((h) => (
                      <PickerButton
                        key={h.value ?? "any"}
                        label={
                          h.value === null ? t("anyTime") : `${String(h.value).padStart(2, "0")}:00`
                        }
                        selected={pendingHour === h.value}
                        onClick={() => setPendingHour(pendingHour === h.value ? null : h.value)}
                      />
                    ))}
                  </Box>
                </Box>
              </Box>

              <Divider />

              {/* Footer */}
              <Box sx={{ display: "flex", justifyContent: "flex-end", gap: 1, px: 2, py: 1 }}>
                <Button
                  variant="text"
                  size="small"
                  onClick={handleClear}
                  sx={{ color: "text.secondary" }}
                >
                  {tc("clear")}
                </Button>
                <Button variant="text" size="small" onClick={handleApply}>
                  {tc("apply")}
                </Button>
              </Box>
            </Paper>
          </Popover>
        </>
      )}
      {panelFacets.filter(isTagValueFacet).map((facet) => (
        <ValueFacetChip key={facet.id} facet={facet} options={valueOpts} />
      ))}
      {activeFacetChips}
      {unmappedNotice}
    </Box>
  );
}
