"use client";

import AutoAwesomeIcon from "@mui/icons-material/AutoAwesome";
import CategoryIcon from "@mui/icons-material/Category";
import DirectionsTransitIcon from "@mui/icons-material/DirectionsTransit";
import FlagIcon from "@mui/icons-material/Flag";
import HistoryIcon from "@mui/icons-material/History";
import HomeIcon from "@mui/icons-material/Home";
import LocationOnIcon from "@mui/icons-material/LocationOn";
import SearchIcon from "@mui/icons-material/Search";
import WorkIcon from "@mui/icons-material/Work";
import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import Divider from "@mui/material/Divider";
import List from "@mui/material/List";
import ListItemButton from "@mui/material/ListItemButton";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import Typography from "@mui/material/Typography";
import type { AutocompleteResult, DistanceReference } from "@openmapx/core";
import {
  formatMeasurementDistance,
  isTransitRawCategory,
  matchRanges,
  normalizeSearchTerm,
  resultDistanceMetres,
  useSettingsStore,
} from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useRef } from "react";
import { BRAND } from "@/integration-api/runtime/theme";
import { VISUALLY_HIDDEN } from "@/lib/visuallyHidden";
import { BrandLogo } from "./BrandLogo";
import { PresetIcon } from "./PresetIcon";
import { useScrollHighlightedOption } from "./useScrollHighlightedOption";

interface AutocompleteDropdownProps {
  suggestions: AutocompleteResult[];
  onSelect: (result: AutocompleteResult) => void;
  highlightedIndex?: number;
  /** Mouse hover moves the keyboard highlight too, so both point at one row. */
  onHighlight?: (index: number) => void;
  distanceReference?: DistanceReference | null;
  /** The text typed; the part of each label it matches is shown in bold. */
  query?: string;
  /**
   * Prefix for the listbox and option ids, so the search input can point at
   * the highlighted option (`aria-activedescendant`). Unique per mounted list.
   */
  idPrefix?: string;
}

export function suggestionListboxId(idPrefix: string): string {
  return `${idPrefix}-listbox`;
}

export function suggestionOptionId(idPrefix: string, index: number): string {
  return `${idPrefix}-option-${index}`;
}

const AIRPORT_RAW_CATEGORY = "aeroway/aerodrome";

function HighlightedLabel({ label, query }: { label: string; query?: string }) {
  const ranges = query ? matchRanges(label, query) : [];
  if (ranges.length === 0) return <>{label}</>;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) parts.push(label.slice(cursor, start));
    parts.push(
      <Box component="strong" key={start} sx={{ fontWeight: 600 }}>
        {label.slice(start, end)}
      </Box>,
    );
    cursor = end;
  }
  if (cursor < label.length) parts.push(label.slice(cursor));
  return <>{parts}</>;
}

const labeledPlaceIcon: Record<string, React.ReactNode> = {
  home: <HomeIcon sx={{ fontSize: 20, color: BRAND }} />,
  work: <WorkIcon sx={{ fontSize: 20, color: BRAND }} />,
};

const iconByType: Record<AutocompleteResult["type"], React.ReactNode> = {
  address: <LocationOnIcon sx={{ fontSize: 20, color: "text.secondary" }} />,
  poi: <SearchIcon sx={{ fontSize: 20, color: "text.secondary" }} />,
  street: <LocationOnIcon sx={{ fontSize: 20, color: "text.secondary" }} />,
  region: <LocationOnIcon sx={{ fontSize: 20, color: "text.secondary" }} />,
  category: <CategoryIcon sx={{ fontSize: 20, color: BRAND }} />,
  transit_stop: <DirectionsTransitIcon sx={{ fontSize: 20, color: BRAND }} />,
  labeled_place: <FlagIcon sx={{ fontSize: 20, color: BRAND }} />,
  nlp_search: <AutoAwesomeIcon sx={{ fontSize: 20, color: BRAND }} />,
  brand: <CategoryIcon sx={{ fontSize: 20, color: BRAND }} />,
  recent_search: <HistoryIcon sx={{ fontSize: 20, color: "text.secondary" }} />,
  text_search: <SearchIcon sx={{ fontSize: 20, color: BRAND }} />,
};

function CategorySvgIcon({ path }: { path: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={20}
      height={20}
      fill={BRAND}
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}

function getResultIcon(s: AutocompleteResult): React.ReactNode {
  if (s.type === "labeled_place" && s.labelKey) {
    return labeledPlaceIcon[s.labelKey] ?? iconByType.labeled_place;
  }

  if (s.iconPath) return <CategorySvgIcon path={s.iconPath} />;

  if (s.presetIconKey) return <PresetIcon iconKey={s.presetIconKey} size={20} />;

  // Use the authoritative rawCategory from the geocoder to decide whether a
  // result is transit infrastructure. The old label-keyword heuristic
  // false-fired on POIs whose names merely contain "Airport", "Bahnhof",
  // "Station" etc. (e.g. "Frankfurt Airport Center I" is an office building).
  if (s.type === "transit_stop" || (s.rawCategory && isTransitRawCategory(s.rawCategory))) {
    return <DirectionsTransitIcon sx={{ fontSize: 20, color: BRAND }} />;
  }

  return iconByType[s.type];
}

// Provider sublabels are display strings, not structured addresses. Only
// remove complete, repeated comma-separated parts; keep every other part so
// equal names in different places still have their locality visible.
function conciseAddress(label: string, sublabel?: string): string | undefined {
  if (!sublabel) return undefined;
  const parts = sublabel.split(",").map((part) => part.trim());
  if (parts.length < 2 || parts.some((part) => !part)) return sublabel;

  const same = (a: string, b: string) => a.toLocaleLowerCase() === b.toLocaleLowerCase();
  const remaining = parts[0] !== undefined && same(parts[0], label.trim()) ? parts.slice(1) : parts;
  const distinct = remaining.filter((part, index) => {
    const previous = remaining[index - 1];
    return previous === undefined || !same(part, previous);
  });
  if (remaining.length === parts.length && distinct.length === remaining.length) return sublabel;
  return distinct.join(", ") || undefined;
}

function resultDescription(s: AutocompleteResult, t: (key: string) => string): string | undefined {
  // A category's icon and name say what it is; only a specific sublabel adds anything.
  if (s.type === "category") return s.sublabel;
  if (s.type === "brand") {
    const action = t("searchBrand");
    return s.sublabel && s.sublabel !== action ? `${action} · ${s.sublabel}` : action;
  }
  if (s.type === "recent_search") return t("recentSearch");
  if (s.type === "text_search") return undefined;

  const typeKeys: Partial<Record<AutocompleteResult["type"], string>> = {
    address: "resultTypeAddress",
    poi: "resultTypePlace",
    street: "resultTypeStreet",
    region: "resultTypeArea",
    transit_stop: "resultTypeStop",
  };
  const typeKey =
    s.rawCategory === AIRPORT_RAW_CATEGORY
      ? "resultTypeAirport"
      : s.rawCategory && isTransitRawCategory(s.rawCategory)
        ? "resultTypeStop"
        : typeKeys[s.type];
  if (!typeKey) return s.sublabel;

  const address = conciseAddress(s.label, s.sublabel);
  // "Place" says nothing a place's own address doesn't; other types still name themselves.
  if (typeKey === "resultTypePlace" && address) return address;
  return address ? `${t(typeKey)} · ${address}` : t(typeKey);
}

/** Diameter of the circle behind each suggestion's icon. */
const ICON_SIZE = 36;
/** Where suggestion text starts: the row's 16px padding, the icon and its 12px gap. */
const TEXT_INSET = 16 + ICON_SIZE + 12;

export function AutocompleteDropdown({
  suggestions,
  onSelect,
  highlightedIndex = -1,
  onHighlight,
  distanceReference,
  query,
  idPrefix,
}: AutocompleteDropdownProps) {
  const t = useTranslations("search");
  const locale = useLocale();
  const units = useSettingsStore((s) => s.units);
  const activeRef = useRef<HTMLLIElement>(null);
  useScrollHighlightedOption(activeRef, highlightedIndex);

  if (suggestions.length === 0) return null;

  return (
    <List
      dense
      disablePadding
      role="listbox"
      id={idPrefix ? suggestionListboxId(idPrefix) : undefined}
      aria-label={t("suggestionsLabel")}
    >
      {suggestions.map((s, i) => {
        const matchedValue = s.searchMatch?.value.trim();
        const label = normalizeSearchTerm(s.label);
        // A category whose name starts with the typed text needs no explanation.
        const namedByQuery =
          s.type === "category" && query && label.startsWith(normalizeSearchTerm(query));
        const showMatchedValue =
          Boolean(matchedValue) &&
          normalizeSearchTerm(matchedValue ?? "") !== label &&
          !namedByQuery;
        const description = resultDescription(s, t);
        const distance = resultDistanceMetres(distanceReference ?? null, s.coordinates);
        const showDistance =
          distance !== null &&
          s.type !== "category" &&
          s.type !== "brand" &&
          s.type !== "nlp_search";
        const renderSuggestion = (mark: ReactNode, credits?: ReactNode) => (
          <li
            key={`${s.type}:${s.id}`}
            ref={i === highlightedIndex ? activeRef : undefined}
            role="presentation"
            style={{ listStyle: "none" }}
          >
            {/* Inset to the text column, so the icons read as one column. */}
            {i > 0 && <Divider aria-hidden sx={{ ml: `${TEXT_INSET}px` }} />}
            <ListItemButton
              role="option"
              id={idPrefix ? suggestionOptionId(idPrefix, i) : undefined}
              aria-selected={i === highlightedIndex}
              // Focus stays in the search input; arrow keys move the highlight.
              tabIndex={-1}
              onClick={() => onSelect(s)}
              onMouseEnter={onHighlight ? () => onHighlight(i) : undefined}
              selected={i === highlightedIndex}
              sx={{ px: 2, py: 1, alignItems: "flex-start" }}
            >
              <ListItemIcon
                sx={{
                  width: ICON_SIZE,
                  minWidth: ICON_SIZE,
                  mr: 1.5,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: 0.25,
                }}
              >
                <Box
                  sx={{
                    width: ICON_SIZE,
                    height: ICON_SIZE,
                    borderRadius: "50%",
                    bgcolor: "var(--omx-hover-bg)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    "& svg": { fontSize: 20 },
                  }}
                >
                  {mark}
                </Box>
                {showDistance && distance !== null && (
                  <Typography
                    component="span"
                    // Read after the name instead (below); here it only shows.
                    aria-hidden
                    sx={{
                      fontSize: 11,
                      lineHeight: 1.2,
                      color: "text.secondary",
                      whiteSpace: "nowrap",
                      // Centred under the circle; a long reading spills into the
                      // gap instead of widening the column and shifting the text.
                      width: ICON_SIZE + 12,
                      textAlign: "center",
                    }}
                  >
                    {formatMeasurementDistance(distance, units, locale)}
                  </Typography>
                )}
              </ListItemIcon>
              <ListItemText
                primary={
                  <Box component="span" sx={{ display: "flex", alignItems: "center", gap: 0.75 }}>
                    <Box component="span" sx={{ minWidth: 0 }}>
                      {s.type === "text_search" ? (
                        s.label
                      ) : (
                        <HighlightedLabel label={s.label} query={query} />
                      )}
                    </Box>
                    {showMatchedValue && (
                      <Chip
                        label={matchedValue}
                        aria-label={`${t("matchedValue")}: ${matchedValue}`}
                        size="small"
                        variant="outlined"
                        sx={{
                          height: 20,
                          fontSize: 11,
                          flexShrink: 0,
                          "& .MuiChip-label": { px: 0.75 },
                        }}
                      />
                    )}
                  </Box>
                }
                secondary={
                  <>
                    {description}
                    {showDistance && distance !== null && (
                      <Box component="span" sx={VISUALLY_HIDDEN}>
                        {`, ${formatMeasurementDistance(distance, units, locale)} ${t(
                          distanceReference?.kind === "user_location" ? "fromYou" : "fromMapCenter",
                        )}`}
                      </Box>
                    )}
                  </>
                }
                slotProps={{
                  primary: { sx: { fontSize: 14, fontWeight: 400 } },
                  secondary: { sx: { fontSize: 12 } },
                }}
              />
            </ListItemButton>
            {credits && (
              <Box sx={{ px: 2, pb: 1, color: "text.secondary", fontSize: "0.65rem" }}>
                {credits}
              </Box>
            )}
          </li>
        );
        return s.type === "brand" && s.brand ? (
          <BrandLogo
            key={`${s.type}:${s.id}`}
            brand={s.brand}
            size={20}
            render={({ mark, credits }) => renderSuggestion(mark, credits)}
          />
        ) : (
          renderSuggestion(getResultIcon(s))
        );
      })}
    </List>
  );
}
