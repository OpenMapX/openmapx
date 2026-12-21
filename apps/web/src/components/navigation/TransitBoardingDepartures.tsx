"use client";

import Box from "@mui/material/Box";
import { useDepartures } from "@openmapx/core";
import {
  contributorsForRecordFields,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { useTranslations } from "next-intl";
import { PanelSectionTitle } from "@/components/panels/shared/PanelSectionTitle";
import { DepartureRow } from "@/components/panels/transit/DepartureRow";
import { TransitQueryNotice } from "@/components/panels/transit/TransitDataStatus";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import type { TransitClockLocation } from "@/lib/transitTime";
import { useNow } from "@/lib/useNow";

/** How many upcoming departures to list. */
const LIMIT = 4;

/**
 * Live departure board for the stop the rider is walking to / waiting at, shown
 * in the journey sheet while heading to a boarding point. The service they're
 * catching is floated to the top; the rest give context ("is mine next?"),
 * reusing the planning {@link DepartureRow}. Polls every 60s via the hook.
 */
export function TransitBoardingDepartures({
  stopId,
  stopName,
  targetTripId,
  targetRouteShortName,
  location,
}: {
  stopId: string;
  stopName: string;
  targetTripId?: string;
  targetRouteShortName?: string;
  /** Where the stop is: its times read in that place's local clock. */
  location?: TransitClockLocation | null;
}) {
  const t = useTranslations("navigation");
  const now = useNow(30_000);
  const query = useDepartures(stopId, 45);
  const { data: departures } = query;
  if (!departures?.length && !query.isError && !query.freshness?.isPartial) return null;

  // Put the service the rider is catching first, then the soonest others.
  const isTarget = (tripId: string, route: string) =>
    (targetTripId && tripId === targetTripId) ||
    (!!targetRouteShortName && route === targetRouteShortName);
  const ordered = [...(departures ?? [])].sort((a, b) => {
    const at = isTarget(a.tripId, a.route.shortName) ? 0 : 1;
    const bt = isTarget(b.tripId, b.route.shortName) ? 0 : 1;
    return at - bt;
  });

  const displayed = ordered.slice(0, LIMIT);
  const receipts = snapshotContributors(
    ...displayed.flatMap((dep) => [
      contributorsForRecordFields(dep, [
        "headsign",
        "platform",
        "scheduledPlatform",
        "canceled",
        "occupancy",
        "remarks",
        "expectedAt",
        "scheduledAt",
        "route.shortName",
        "route.color",
        "route.mode",
        ...(dep.atOtherStop ? ["stop.name"] : []),
      ]),
      contributorsForRecordFields(dep.route, ["shortName", "mode", "color"]),
      ...(dep.atOtherStop && dep.stop ? [contributorsForRecordFields(dep.stop, ["name"])] : []),
    ]),
  );
  return (
    <Box>
      <Box sx={{ px: 2, pt: 1.5 }}>
        <PanelSectionTitle gutterBottom={false}>
          {t("departuresAt", { stop: stopName })}
        </PanelSectionTitle>
      </Box>
      <TransitQueryNotice
        failed={query.isError}
        partial={query.freshness?.isPartial}
        onRetry={() => {
          void query.refetch();
        }}
        retrying={query.isFetching}
      />
      {displayed.map((dep) => (
        <DepartureRow
          key={`${dep.tripId}-${dep.scheduledAt}`}
          departure={dep}
          showPlatform
          now={now}
          freshness={query.freshness}
          queryFailed={query.isError}
          location={location}
        />
      ))}
      <AttributionStrip inset attributions={receipts} />
    </Box>
  );
}
