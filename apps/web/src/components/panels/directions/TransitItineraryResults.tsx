"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Divider from "@mui/material/Divider";
import Typography from "@mui/material/Typography";
import { useDirectionsStore } from "@openmapx/core";
import { transitItineraryFingerprint } from "@openmapx/core/navigation";
import { snapshotContributors } from "@openmapx/mobility-core/contributors";
import { useTranslations } from "next-intl";
import { TransitDetailsView } from "@/components/panels/directions/TransitDetailsView";
import { TransitItineraryCard } from "@/components/panels/directions/TransitRouteView";
import { useMobileSheet } from "@/components/panels/sheet/sheetState";
import { AttributionDetailsGroup } from "@/components/ui/AttributionDetailsGroup";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { planState, type RouteRecoveryActions, RouteResultStates } from "./RouteResultStates";
import { findTransitItinerary } from "./transitPlanPages";
import type { DirectionsDetailsNavigation } from "./useDirectionsDetailsNavigation";
import type { TransitDirectionsPlan } from "./useTransitDirectionsPlan";
import { arrivalClock, useTripTimeZones } from "./useTripTimeZones";

type TransitItinerary = TransitDirectionsPlan["itineraries"][number];

/** The lowest finite CO₂ figure among the itineraries, when at least two can be compared. */
function lowestCo2Grams(itineraries: readonly TransitItinerary[]): number | null {
  const values = itineraries
    .map((itinerary) => itinerary.co2Grams)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return values.length < 2 ? null : Math.min(...values);
}

/**
 * The itinerary whose details are open, when it belongs to the current search.
 * An answer that no longer lists it doesn't take it away from its reader.
 */
export function openTransitItinerary(
  transit: TransitDirectionsPlan,
  details: DirectionsDetailsNavigation,
): TransitItinerary | undefined {
  if (details.transit?.identity !== transit.queryIdentity) return undefined;
  const itineraries = transit.isChained
    ? (transit.chainQuery.data?.segments.map(({ itinerary }) => itinerary) ?? [])
    : transit.itineraries;
  const index = findTransitItinerary(itineraries, details.transit.itinerary);
  return itineraries[index] ?? details.transit.itinerary;
}

/**
 * The trip's ends and the zones their times render in. A segment of a trip with
 * stops on the way runs between two of its waypoints.
 */
function useTripEnds(
  imported?: TransitItinerary,
  segment?: { fromIndex: number; toIndex: number },
) {
  const waypoints = useDirectionsStore((s) => s.waypoints);
  const origin = waypoints.at(segment?.fromIndex ?? 0);
  const destination = waypoints.at(segment?.toIndex ?? -1);
  const first = imported?.legs[0]?.from;
  const last = imported?.legs.at(-1)?.to;
  const zones = useTripTimeZones(
    first ? [first.lng, first.lat] : (origin?.coords ?? null),
    last ? [last.lng, last.lat] : (destination?.coords ?? null),
  );
  return {
    originLabel: first?.name ?? origin?.label ?? "",
    destinationLabel: last?.name ?? destination?.label ?? "",
    zones,
  };
}

interface TransitItineraryResultsProps {
  transit: TransitDirectionsPlan;
  recovery: RouteRecoveryActions;
  details: DirectionsDetailsNavigation;
  onNotify: (message: string) => void;
}

/** A transit plan's itineraries, with paging to earlier and later connections. */
export function TransitItineraryResults({
  transit,
  recovery,
  details,
  onNotify,
}: TransitItineraryResultsProps) {
  const t = useTranslations("directions");
  const tc = useTranslations("common");
  const { snapTo } = useMobileSheet();
  const activeItineraryIndex = useDirectionsStore((s) => s.activeItineraryIndex);
  const { zones } = useTripEnds(
    transit.isImported ? transit.itineraries[activeItineraryIndex] : undefined,
  );
  const { itineraries, paging } = transit;
  const { planQuery } = transit;
  const loading = planQuery.isLoading;
  // Earlier and later connections join the list, which stays while they load.
  const listed = planQuery.data !== undefined || (paging.isPage && itineraries.length > 0);
  const plan = planState(
    { ...planQuery, data: listed ? itineraries : undefined, isLoading: loading && !listed },
    (list) => list.length === 0,
  );
  const lowestCo2 = lowestCo2Grams(itineraries);

  const replaceRefreshed = (
    itinerary: TransitItinerary,
    updated: TransitItinerary,
    changed: boolean,
    fallbackOccurred: boolean,
  ) => {
    const { transitItineraries, activeItineraryIndex, updateTransitItinerary } =
      useDirectionsStore.getState();
    if (!transitItineraries.includes(itinerary)) return;
    const retained =
      !fallbackOccurred &&
      transitItineraryFingerprint(updated) === transitItineraryFingerprint(itinerary)
        ? { ...updated, regionalOnly: itinerary.regionalOnly }
        : updated;
    updateTransitItinerary(itinerary, retained);
    if (transitItineraries[activeItineraryIndex] === itinerary) transit.choose(retained);
    if (changed || fallbackOccurred) {
      onNotify(fallbackOccurred ? t("connectionReplanned") : t("connectionUpdated"));
    }
  };

  return (
    <RouteResultStates state={plan} recovery={recovery}>
      {itineraries.map((itin, i) => (
        // Another search has cards of its own, so that a start still under way ends
        // with the search it belongs to.
        // biome-ignore lint/suspicious/noArrayIndexKey: itineraries have no stable id
        <Box key={`${transit.queryIdentity} ${i}`}>
          <TransitItineraryCard
            itinerary={itin}
            freshness={transit.freshnessByItinerary.get(itin)}
            active={i === activeItineraryIndex}
            isLowestCo2={lowestCo2 !== null && itin.co2Grams === lowestCo2}
            replanOptions={transit.replanOptions}
            originTimeZone={zones.originTimeZone}
            destinationTimeZone={zones.destinationTimeZone}
            onSelect={() => {
              transit.choose(itin);
              useDirectionsStore.getState().setActiveItineraryIndex(i);
              snapTo("peek");
            }}
            onDetails={() => {
              transit.choose(itin);
              details.openTransit({ identity: transit.queryIdentity, itinerary: itin });
            }}
            onRefreshed={(updated, changed, fallbackOccurred) =>
              replaceRefreshed(itin, updated, changed, fallbackOccurred)
            }
          />
          {i < itineraries.length - 1 && <Divider />}
        </Box>
      ))}
      {itineraries.some((itinerary) => arrivalClock(itinerary.endTime, zones).label) && (
        <Typography component="p" variant="caption" sx={{ color: "text.secondary", px: 2, pb: 1 }}>
          {t("arrivalInDestinationTime")}
        </Typography>
      )}
      {(paging.previousToken || paging.nextToken || (paging.isPage && loading)) && (
        <Box sx={{ px: 2, py: 1, borderTop: "1px solid", borderColor: "divider" }}>
          <Box sx={{ display: "flex", justifyContent: "space-between", gap: 1 }}>
            <Button
              size="small"
              disabled={!paging.previousToken || loading}
              loading={loading && paging.direction === "previous"}
              onClick={paging.loadPrevious}
            >
              {t("earlierConnections")}
            </Button>
            <Button
              size="small"
              disabled={!paging.nextToken || loading}
              loading={loading && paging.direction === "next"}
              onClick={paging.loadNext}
            >
              {t("laterConnections")}
            </Button>
          </Box>
        </Box>
      )}
      <AttributionStrip
        attributions={transit.attributions}
        variant="panel-header"
        label={tc("dataSources")}
      />
    </RouteResultStates>
  );
}

interface TransitItineraryDetailsProps {
  transit: TransitDirectionsPlan;
  itinerary: TransitItinerary;
  details: DirectionsDetailsNavigation;
}

/** One itinerary's legs, with its alternatives and the sources that supplied it. */
export function TransitItineraryDetails({
  transit,
  itinerary,
  details,
}: TransitItineraryDetailsProps) {
  const tc = useTranslations("common");
  const { originLabel, destinationLabel, zones } = useTripEnds(
    transit.isImported ? itinerary : undefined,
    details.transit?.segment,
  );
  const lowestCo2 = lowestCo2Grams(transit.itineraries);
  return (
    <AttributionDetailsGroup shareNotices="journey" placement="footer" label={tc("dataSources")}>
      <TransitDetailsView
        itinerary={itinerary}
        freshness={transit.freshnessByItinerary.get(itinerary)}
        isLowestCo2={lowestCo2 !== null && itinerary.co2Grams === lowestCo2}
        originLabel={originLabel}
        destinationLabel={destinationLabel}
        provider={transit.planQuery.data?.provider}
        attributions={snapshotContributors(itinerary.contributors ?? [])}
        originTimeZone={zones.originTimeZone}
        destinationTimeZone={zones.destinationTimeZone}
        onSelectItinerary={
          transit.isChained
            ? undefined
            : (parent, candidate) => {
                const selected = transit.selectAlternative(parent, candidate);
                if (selected)
                  details.openTransit({ identity: transit.queryIdentity, itinerary: selected });
              }
        }
        onBack={details.closeTransit}
      />
    </AttributionDetailsGroup>
  );
}
