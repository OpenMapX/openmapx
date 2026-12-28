"use client";

import { useTravelTimeStore } from "@integrations/overlay-tool-travel-time/store";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import type {
  BrandDetail,
  CategoryCardEnrichmentResponse,
  CategoryPlace,
  DistanceReference,
  TagPredicate,
} from "@openmapx/core";
import {
  AD_HOC_CATEGORY_ID,
  categoryPlaceToPlace,
  isAreaTooLarge,
  makeSyntheticStopPlace,
  PANEL,
  resolveStopAsPlace,
  sortResultsByIntent,
  useBrandLogos,
  useCapabilities,
  useCategoryFacetStore,
  useCategorySearchStore,
  useOpeningHoursStore,
  usePlaceStore,
  useSidebarStore,
  useTransitStops,
} from "@openmapx/core";
import {
  contributorsForRecordFields,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { TransitStop } from "@openmapx/mobility-core/transit";
import { useLocale, useTranslations } from "next-intl";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { distinctBrandQids } from "@/components/map/CategoryResultMarkers";
import { useExpandOnBackgroundTap } from "@/components/panels/sheet/sheetState";
import { AttributionDetailsGroup } from "@/components/ui/AttributionDetailsGroup";
import { PlaceResultRow } from "@/components/ui/PlaceResultRow";
import {
  ResultItemName,
  ResultList,
  ResultListItem,
  ResultRowSkeleton,
} from "@/components/ui/ResultListItem";
import { ResultNotice } from "@/components/ui/ResultNotice";
import { usePlaceEnrichment } from "@/hooks/usePlaceEnrichment";
import { useTimeout } from "@/hooks/useTimers";
import { useMap } from "@/integration-api/map/MapContext";
import { useExploreReachResults } from "@/lib/useExploreReachResults";
import { transportMode } from "../transit/transportMode";
import { BrandHeaderCard } from "./BrandHeaderCard";
import { CategoryResultsHeader } from "./CategoryResultsHeader";
import { cachedSummary, useCardEnrichment } from "./useCardEnrichment";
import { useCategoryMapSync } from "./useCategoryMapSync";

const SLOW_SEARCH_NOTICE_MS = 8_000;

/** What the list covers while the downloaded areas stand in for the server. */
const DEVICE_NOTES = {
  ready: "offlineAreasSearched",
  around: "offlineAreasAroundMiddle",
  incomplete: "offlineAreasIncomplete",
  unreadable: "offlineAreasIncomplete",
  "no-areas": "offlineNoAreas",
  "not-covered": "offlineViewNotDownloaded",
  "not-on-maps": "offlineKindNotOnMaps",
} as const;

function SearchLoading({ waitingForResponse }: { waitingForResponse: boolean }) {
  const ts = useTranslations("search");
  const [slow, setSlow] = useState(false);

  useTimeout(() => setSlow(true), waitingForResponse ? SLOW_SEARCH_NOTICE_MS : null);

  return (
    <Box sx={{ px: 2, py: 2 }}>
      {slow ? (
        <ResultNotice tone="info" pending>
          {ts("searchTakingLonger")}
        </ResultNotice>
      ) : (
        [0, 1, 2, 3, 4].map((i) => (
          <Box key={i} sx={{ mb: 2 }}>
            <ResultRowSkeleton />
          </Box>
        ))
      )}
    </Box>
  );
}

// Human-readable label for a dropped `require` predicate, for the relaxation
// notice. Prefers the meaningful term: the value for things like `cuisine~thai`,
// or the (last segment of the) key for affirmative tags like `diet:vegan=yes`.
const AFFIRMATIVE_VALUES = new Set(["yes", "only", "true", "1", "wlan"]);
function relaxedFilterLabel(pred: TagPredicate): string {
  const tail = pred.key.includes(":") ? (pred.key.split(":").pop() ?? pred.key) : pred.key;
  const niceKey = tail.replace(/_/g, " ");
  const value = pred.value;
  if (!value || AFFIRMATIVE_VALUES.has(value)) return niceKey;
  return `${niceKey}: ${value}`;
}

function TransitStopCard({
  stop,
  onSelect,
}: {
  stop: TransitStop;
  onSelect: (stop: TransitStop) => void;
}) {
  const t = useTranslations("transit");
  return (
    <ResultListItem onClick={() => onSelect(stop)} hoverBg="action.hover">
      <ResultItemName>{stop.name}</ResultItemName>
      <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
        {Array.from(new Set(stop.modes)).map((m) => {
          const { Icon, labelKey } = transportMode(m);
          return (
            <Icon
              titleAccess={t(labelKey)}
              key={m}
              fontSize="inline"
              sx={{ color: "text.secondary" }}
            />
          );
        })}
      </Box>
    </ResultListItem>
  );
}

/** Why there are no results, with what helps: zooming in, trying again or neither. */
function FailedResults({
  stops,
  error,
  onZoomIn,
  onRetry,
}: {
  stops: boolean;
  error: unknown;
  onZoomIn: () => void;
  onRetry: () => void;
}) {
  const ts = useTranslations("search");
  const tc = useTranslations("common");
  const tm = useTranslations("map");
  const { offers } = useCapabilities();
  const tooLarge = isAreaTooLarge(error);
  const offered = offers(stops ? "transit" : "poi-search");
  return (
    <Box sx={{ px: 2, py: 2 }}>
      {offered ? (
        <ResultNotice
          tone={tooLarge ? "info" : "error"}
          action={{
            label: tooLarge ? tm("zoomIn") : tc("retry"),
            kind: tooLarge ? "zoom" : "retry",
            onClick: tooLarge ? onZoomIn : onRetry,
          }}
        >
          {tooLarge ? ts("zoomInToSearch") : ts("failedToLoad")}
        </ResultNotice>
      ) : (
        <ResultNotice tone="info">
          {ts(stops ? "stopsNotOffered" : "placesNotOffered")}
        </ResultNotice>
      )}
    </Box>
  );
}

export function CategoryResultsContent() {
  const locale = useLocale();
  const ts = useTranslations("search");
  const tm = useTranslations("map");
  const activeCategory = useCategorySearchStore((s) => s.activeCategory);
  const searchBbox = useCategorySearchStore((s) => s.searchBbox);
  const setSearchBbox = useCategorySearchStore((s) => s.setSearchBbox);
  const setMapMoved = useCategorySearchStore((s) => s.setMapMoved);
  const setHoveredCategoryPlaceId = useCategorySearchStore((s) => s.setHoveredCategoryPlaceId);
  const anchor = useCategorySearchStore((s) => s.anchor);
  const adHocLabel = useCategorySearchStore((s) => s.adHocLabel);
  const activeBrand = useCategorySearchStore((s) => s.activeBrand);
  const adHocFilter = useCategorySearchStore((s) => s.adHocFilter);
  const setAdHocFilter = useCategorySearchStore((s) => s.setAdHocFilter);
  const mode = useCategorySearchStore((s) => s.mode);
  const searchRevision = useCategorySearchStore((s) => s.searchRevision);
  const autoRefresh = useCategorySearchStore((s) => s.autoRefresh);
  const setAutoRefresh = useCategorySearchStore((s) => s.setAutoRefresh);
  const openingHoursFilter = useOpeningHoursStore((s) => s.openingHoursFilter);
  const facetSelections = useCategoryFacetStore((s) => s.selections);
  const reachActive = useTravelTimeStore(
    (s) => s.isActive && s.anchored && s.origin !== null && s.onlyWithinReach,
  );
  // Viewport text search (top search bar, no anchor) behaves like a category:
  // panning offers "search this area" + the auto-refresh toggle.
  const isViewportText = mode === "text" && anchor === null;
  const setSelectedPlace = usePlaceStore((s) => s.setSelectedPlace);
  const { selectWithEnrichment } = usePlaceEnrichment();
  const { flyTo, mapRef, mapReady, zoomIn, zoomOut } = useMap();
  const expandOnBackgroundTap = useExpandOnBackgroundTap();

  const {
    filtered,
    providerFiltered,
    defaultSort,
    isLoading,
    isError,
    error,
    partial,
    truncated,
    total,
    relaxed,
    isTransitCategory,
    refetch,
    distanceReference,
    device,
  } = useExploreReachResults();
  const transitStopsQuery = useTransitStops(isTransitCategory ? searchBbox : null);
  const { data: transitStops } = transitStopsQuery;
  const transitAttributions = useMemo(
    () =>
      snapshotContributors(
        ...(transitStops ?? []).map((stop) =>
          contributorsForRecordFields(stop, [
            ...(stop.name ? ["name"] : []),
            // The card shows the first icon for each mode. Preserve index-level
            // overrides, including [] on a child of the modes container.
            ...stop.modes.flatMap((mode, index) =>
              stop.modes.indexOf(mode) === index ? [`modes.${index}`] : [],
            ),
          ]),
        ),
      ),
    [transitStops],
  );
  const transitLoading = isTransitCategory && transitStopsQuery.isLoading;
  const loading = isTransitCategory ? transitLoading : isLoading;
  const waitingForResponse = isTransitCategory ? transitStopsQuery.isFetching : isLoading;
  const hasAdHocPredicates =
    (adHocFilter?.require?.length ?? 0) > 0 || (adHocFilter?.exclude?.length ?? 0) > 0;
  const hasAppliedFilters =
    !isTransitCategory &&
    !device &&
    (openingHoursFilter !== "any" ||
      (activeCategory !== AD_HOC_CATEGORY_ID &&
        Object.values(facetSelections).some((values) => values.length > 0)) ||
      reachActive ||
      hasAdHocPredicates);

  const clearAppliedFilters = () => {
    useOpeningHoursStore.getState().reset();
    useCategoryFacetStore.getState().reset();
    if (reachActive) useTravelTimeStore.getState().setOnlyWithinReach(false);
    if (adHocFilter && hasAdHocPredicates) {
      const { require: _require, exclude: _exclude, ...baseFilter } = adHocFilter;
      setAdHocFilter(baseFilter, "", { preserveSearch: true });
    }
  };

  const [sortChoice, setSortChoice] = useState<{
    revision: number;
    value: "relevance" | "distance";
  } | null>(null);
  const chosenSort = sortChoice?.revision === searchRevision ? sortChoice.value : null;
  const results = useMemo(() => {
    if (!chosenSort) return filtered;
    if (chosenSort === "relevance") return providerFiltered ?? filtered;
    return sortResultsByIntent(
      providerFiltered ?? filtered,
      "distance",
      distanceReference?.coordinates ?? null,
    );
  }, [chosenSort, distanceReference, filtered, providerFiltered]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const cardSummaries = useCardEnrichment({
    results,
    locale,
    searchRevision,
    activeCategory,
    isTransitCategory,
    scrollRef,
  });
  // Mounted cards own their displayed fields and file-specific image credits.
  // Don't register a second union of the same (and offscreen) POI receipts here.
  // Resolved once here (not per row — see useBrandLogos) so hook count stays
  // fixed no matter how many rows carry a brand identity.
  const brandQids = useMemo(() => distinctBrandQids(results ?? []), [results]);
  const brandLogos = useBrandLogos(brandQids);
  const headerCount = isTransitCategory
    ? !transitLoading && !transitStopsQuery.isError && transitStops
      ? transitStops.length
      : null
    : !isLoading && !isError && results
      ? results.length
      : null;

  useCategoryMapSync({
    activeCategory,
    isViewportText,
    autoRefresh,
    mapRef,
    mapReady,
    setSearchBbox,
    setMapMoved,
  });

  const handleSelectPlace = useCallback(
    (place: CategoryPlace) => {
      flyTo(place.coordinates, 17);
      setSelectedPlace(categoryPlaceToPlace(place, activeCategory ?? undefined));
      useSidebarStore.getState().openDetail(PANEL.PLACE_CARD);
    },
    [activeCategory, flyTo, setSelectedPlace],
  );

  const handleHoverEnd = useCallback(
    () => setHoveredCategoryPlaceId(null),
    [setHoveredCategoryPlaceId],
  );

  const handleSelectStop = (s: TransitStop) => {
    flyTo([s.lng, s.lat], 16);
    selectWithEnrichment(makeSyntheticStopPlace(s), () => resolveStopAsPlace(s));
    useSidebarStore.getState().openDetail(PANEL.PLACE_CARD);
  };

  return (
    // Tapping the collapsed sheet opens it to mid — at peek height only the
    // top of the results list is visible, so any tap should reveal the rest.
    // Keyboard users change the sheet's height from the focusable sheet itself.
    // biome-ignore lint/plugin/noClickableLayoutElement: background tap, not an action
    <Box ref={scrollRef} onClick={expandOnBackgroundTap} sx={{ flex: 1, overflowY: "auto" }}>
      <AttributionDetailsGroup placement="footer">
        <BrandHeaderCard />
        {(anchor || activeCategory || isViewportText || headerCount !== null) && (
          <CategoryResultsHeader
            count={headerCount}
            isTransit={isTransitCategory}
            sort={
              chosenSort ??
              (defaultSort === "distance" && distanceReference ? "distance" : "relevance")
            }
            onSort={(value) => setSortChoice({ revision: searchRevision, value })}
            distanceReference={distanceReference ?? null}
            showTravelTime={Boolean(anchor)}
            showMapUpdate={Boolean(activeCategory || isViewportText)}
            autoRefresh={autoRefresh}
            onAutoRefresh={setAutoRefresh}
            adHocLabel={activeCategory === AD_HOC_CATEGORY_ID ? adHocLabel : null}
            attributions={
              headerCount !== null && headerCount > 0
                ? isTransitCategory
                  ? transitAttributions
                  : null
                : null
            }
          />
        )}
        {loading && (
          <SearchLoading
            key={`${mode}:${activeCategory}:${searchRevision}:${JSON.stringify(adHocFilter)}:${waitingForResponse}`}
            waitingForResponse={waitingForResponse}
          />
        )}
        {(isTransitCategory ? transitStopsQuery.isError : isError) && (
          <FailedResults
            stops={isTransitCategory}
            error={isTransitCategory ? transitStopsQuery.error : error}
            onZoomIn={zoomIn}
            onRetry={() => void (isTransitCategory ? transitStopsQuery.refetch() : refetch())}
          />
        )}
        {device && device !== "searching" && (
          <Box sx={{ px: 2, pt: 1.5 }}>
            <ResultNotice tone="info">{ts(DEVICE_NOTES[device])}</ResultNotice>
          </Box>
        )}
        {!isTransitCategory && !isError && partial && (
          <Box sx={{ px: 2, pt: 1.5 }}>
            <ResultNotice tone="info">{ts("partialResults")}</ResultNotice>
          </Box>
        )}
        {/* The area holds more matches than the result cap returns. `partial`
          already tells the stronger story (something failed), so only one of the
          two notices ever shows. Both phrasings describe the *area*, never "showing
          N" — the count below is post-filter, so a "showing N" here would contradict
          it whenever an hours or facet chip is active. */}
        {!isTransitCategory && !isError && !partial && truncated && (
          <Box sx={{ px: 2, pt: 1.5 }}>
            <ResultNotice tone="info">
              {total === undefined
                ? ts("truncatedResultsUnknown")
                : ts("truncatedResults", { total })}
            </ResultNotice>
          </Box>
        )}
        {!isTransitCategory && !isError && relaxed && relaxed.length > 0 && (
          <Box sx={{ px: 2, pt: 1.5 }}>
            <ResultNotice tone="info">
              {ts("relaxedFilters", { filters: relaxed.map(relaxedFilterLabel).join(", ") })}
            </ResultNotice>
          </Box>
        )}
        {/* Transit: empty state */}
        {isTransitCategory &&
          !transitLoading &&
          !transitStopsQuery.isError &&
          transitStops &&
          transitStops.length === 0 && (
            <Box sx={{ px: 2, py: 4, textAlign: "center" }}>
              <Typography
                sx={{
                  color: "text.secondary",
                }}
              >
                {ts("noStopsFound")}
              </Typography>
              <Typography variant="body2" sx={{ color: "text.secondary", mt: 1 }}>
                {ts("moveMapToSearch")}
              </Typography>
              <Button size="small" variant="outlined" sx={{ mt: 1.5 }} onClick={zoomOut}>
                {tm("zoomOut")}
              </Button>
            </Box>
          )}
        {/* Transit: results list */}
        {isTransitCategory &&
          !transitLoading &&
          !transitStopsQuery.isError &&
          transitStops &&
          transitStops.length > 0 && (
            <ResultList
              items={transitStops}
              getKey={(stop) => stop.id}
              renderItem={(stop) => <TransitStopCard stop={stop} onSelect={handleSelectStop} />}
            />
          )}
        {/* Non-transit: empty state */}
        {!isTransitCategory && !isLoading && !isError && results && results.length === 0 && (
          <Box sx={{ px: 2, py: 4, textAlign: "center" }}>
            <Typography
              sx={{
                color: "text.secondary",
              }}
            >
              {activeBrand
                ? ts("noBrandLocationsInView", { brand: activeBrand.name })
                : ts("noResultsFound")}
            </Typography>
            {!hasAppliedFilters && (
              <Typography variant="body2" sx={{ color: "text.secondary", mt: 1 }}>
                {ts("moveMapToSearch")}
              </Typography>
            )}
            <Button
              size="small"
              variant="outlined"
              sx={{ mt: 1.5 }}
              onClick={hasAppliedFilters ? clearAppliedFilters : zoomOut}
            >
              {hasAppliedFilters ? ts("clearFilters") : tm("zoomOut")}
            </Button>
          </Box>
        )}
        {/* Non-transit: results list */}
        {!isTransitCategory && !isLoading && !isError && results && results.length > 0 && (
          <ResultList
            items={results}
            getKey={(place) => place.id}
            renderItem={(place) => (
              <CategoryPlaceRow
                place={place}
                summary={cachedSummary(cardSummaries, place, locale)}
                onSelect={handleSelectPlace}
                onHover={setHoveredCategoryPlaceId}
                onHoverEnd={handleHoverEnd}
                brandLogos={brandLogos}
                distanceReference={distanceReference ?? null}
              />
            )}
          />
        )}
      </AttributionDetailsGroup>
    </Box>
  );
}

const CategoryPlaceRow = memo(function CategoryPlaceRow({
  place,
  summary,
  onSelect,
  onHover,
  onHoverEnd,
  brandLogos,
  distanceReference,
}: {
  place: CategoryPlace;
  summary?: CategoryCardEnrichmentResponse["results"][number];
  onSelect: (place: CategoryPlace) => void;
  onHover: (id: string) => void;
  onHoverEnd: () => void;
  brandLogos?: Map<string, BrandDetail | undefined>;
  distanceReference: DistanceReference | null;
}) {
  const isHovered = useCategorySearchStore((s) => s.hoveredCategoryPlaceId === place.id);
  return (
    <Box data-card-id={place.id}>
      <PlaceResultRow
        place={place}
        summary={summary}
        isHovered={isHovered}
        onSelect={onSelect}
        onHover={onHover}
        onHoverEnd={onHoverEnd}
        brandLogos={brandLogos}
        distanceReference={distanceReference}
      />
    </Box>
  );
});
