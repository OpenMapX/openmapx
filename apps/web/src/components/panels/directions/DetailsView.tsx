"use client";

import DownloadIcon from "@mui/icons-material/Download";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Collapse from "@mui/material/Collapse";
import Divider from "@mui/material/Divider";
import Typography from "@mui/material/Typography";
import type { Route, RouteCountrySpan, RouteStep } from "@openmapx/core";
import {
  countryAtMeters,
  formatDuration,
  formatOverviewDistance,
  useCountryFromCoordinates,
  useNavigationStore,
} from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  contributorsForNestedRecordFields,
  contributorsForRecordFields,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { ElevationProfile } from "@/components/elevation/ElevationProfile";
import { DirectionsDetailHeader } from "@/components/panels/directions/DirectionsDetailHeader";
import { StepRow } from "@/components/panels/directions/StepRow";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { SectionAttribution } from "@/components/ui/SectionAttribution";
import { transitionFor } from "@/integration-api/runtime/theme";
import { stepManeuver } from "@/lib/navigation/maneuverIcon";
import type { StartFailure } from "@/lib/navigation/trip/useStartNavigation";
import { RouteStartButton, RouteStartError } from "./routeCardChrome";

/**
 * The sign-palette country for each step, where the step's maneuver sits
 * along the route. Only the route being navigated has countries from its
 * map-match; any other route, and any stretch not matched yet, falls back to
 * the origin's.
 */
function stepCountries(
  steps: readonly RouteStep[],
  startMeters: number,
  spans: RouteCountrySpan[] | null,
  fallback: string | null | undefined,
): (string | null | undefined)[] {
  let along = startMeters;
  return steps.map((step) => {
    const country = spans ? countryAtMeters(spans, along) : undefined;
    along += step.distance;
    return country ?? fallback;
  });
}

export function DetailsView({
  route,
  attributions,
  stopAttributions = [],
  originLabel,
  destinationLabel,
  waypointLabels,
  units,
  onBack,
  onStart,
  startDisabled,
  startError,
  onExportGpx,
}: {
  route: Route;
  attributions?: readonly Attribution[];
  /** The sources of stop names that were planned rather than entered. */
  stopAttributions?: readonly Attribution[];
  originLabel: string;
  destinationLabel: string;
  waypointLabels?: string[];
  units: "metric" | "imperial";
  onBack: () => void;
  /** Omitted during active navigation and for modes without turn-by-turn guidance. */
  onStart?: () => void;
  startDisabled?: boolean;
  startError?: StartFailure | null;
  /** Omitted where the route cannot be saved to a file. */
  onExportGpx?: () => void;
}) {
  const t = useTranslations("directions");
  const tSaved = useTranslations("saved");
  const locale = useLocale();
  const hasLegs = route.legs && route.legs.length > 1;
  const [expandedLegs, setExpandedLegs] = useState<Set<number>>(
    () => new Set(route.legs.map((_, i) => i)),
  );
  const toggleLeg = (index: number) =>
    setExpandedLegs((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  const creditRoot = { ...route, contributors: route.contributors ?? attributions ?? [] };
  const headerCredits = contributorsForRecordFields(creditRoot, [
    "distance",
    "duration",
    ...(route.summary ? ["summary"] : []),
  ]);
  const stepCredits = (steps: readonly RouteStep[], legIndex?: number) =>
    snapshotContributors(
      ...steps.map((step, index) =>
        contributorsForNestedRecordFields(
          creditRoot,
          [
            ...(legIndex === undefined || !route.legs[legIndex]
              ? []
              : [{ field: `legs.${legIndex}`, record: route.legs[legIndex] }]),
            { field: `steps.${index}`, record: step },
          ],
          [
            "instruction",
            "distance",
            "duration",
            ...(step.lanes?.length ? ["lanes", ...(step.maneuver ? ["maneuver"] : [])] : []),
            ...(step.sign ? ["sign"] : []),
          ],
        ),
      ),
    );
  const routeCredits = snapshotContributors(
    headerCredits,
    stopAttributions,
    hasLegs
      ? snapshotContributors(
          ...route.legs.map((leg, index) =>
            snapshotContributors(
              contributorsForNestedRecordFields(
                creditRoot,
                [{ field: `legs.${index}`, record: leg }],
                ["distance", "duration"],
              ),
              expandedLegs.has(index) ? stepCredits(leg.steps, index) : [],
            ),
          ),
        )
      : stepCredits(route.steps),
  );
  const dist = formatOverviewDistance(route.distance, units, locale);

  const intermediateLabels = waypointLabels ? waypointLabels.slice(1, -1).filter(Boolean) : [];

  // One reverse geocode for the sign palette, only when some step carries
  // signage — a plain route pays no lookup.
  const countryEnabled = route.steps.some((step) => !!step.sign);
  const { data: country } = useCountryFromCoordinates(route.geometry[0] ?? null, countryEnabled);
  const routeCountries = useNavigationStore((s) => (s.route === route ? s.routeCountries : null));
  const countries = stepCountries(route.steps, 0, routeCountries, country);

  return (
    <Box>
      <DirectionsDetailHeader
        originLabel={originLabel}
        destinationLabel={destinationLabel}
        viaLabels={intermediateLabels}
        onBack={onBack}
      />
      <Divider />
      <Box sx={{ px: 2, py: 1.5 }}>
        <Box
          sx={{
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: 1.5,
          }}
        >
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant="h6" component="span" sx={{ fontWeight: 500 }}>
              {formatDuration(route.duration, locale)}{" "}
            </Typography>
            <Typography
              variant="body1"
              component="span"
              sx={{
                color: "text.secondary",
              }}
            >
              ({dist})
            </Typography>
            {route.summary && (
              <Typography
                variant="body2"
                sx={{
                  color: "text.secondary",
                  display: "block",
                }}
              >
                {route.summary}
              </Typography>
            )}
          </Box>
          {onStart && (
            <Box sx={{ flexShrink: 0, pt: 0.25 }}>
              <RouteStartButton disabled={startDisabled} onClick={onStart} />
            </Box>
          )}
        </Box>
        <RouteStartError error={startError} />
        {onExportGpx && (
          <Button
            size="small"
            startIcon={<DownloadIcon />}
            onClick={onExportGpx}
            sx={{ mt: 1, ml: -1, px: 1 }}
          >
            {tSaved("exportAsGpx")}
          </Button>
        )}
      </Box>
      <Divider />
      {hasLegs ? (
        <LegByLegView
          route={route}
          expandedLegs={expandedLegs}
          toggleLeg={toggleLeg}
          waypointLabels={waypointLabels ?? [originLabel, destinationLabel]}
          units={units}
          country={country}
          routeCountries={routeCountries}
          t={t}
        />
      ) : (
        <>
          <Box sx={{ px: 2, py: 1.5 }}>
            <Typography
              variant="body2"
              sx={{
                fontWeight: 700,
              }}
            >
              {originLabel || t("origin")}
            </Typography>
          </Box>
          {route.steps.map((step, i) =>
            // The destination heading below says where the route ends.
            step.maneuver?.type === "arrive" ? null : (
              <StepRow
                // biome-ignore lint/suspicious/noArrayIndexKey: steps have no stable id
                key={i}
                instruction={step.instruction}
                distance={step.distance}
                duration={step.duration}
                units={units}
                lanes={step.lanes}
                maneuver={stepManeuver(route.steps, i)}
                sign={step.sign}
                country={countries[i]}
              />
            ),
          )}
          <Box sx={{ px: 2, py: 1.5 }}>
            <Typography
              variant="body2"
              sx={{
                fontWeight: 700,
              }}
            >
              {destinationLabel || t("destination")}
            </Typography>
          </Box>
        </>
      )}
      {route.mode !== "transit" && <ElevationProfile route={route} units={units} />}
      <SectionAttribution attributions={routeCredits} inset />
    </Box>
  );
}

function LegByLegView({
  route,
  expandedLegs,
  toggleLeg,
  waypointLabels,
  units,
  country,
  routeCountries,
  t,
}: {
  route: Route;
  expandedLegs: ReadonlySet<number>;
  toggleLeg: (index: number) => void;
  waypointLabels: string[];
  units: "metric" | "imperial";
  country: string | null | undefined;
  routeCountries: RouteCountrySpan[] | null;
  t: ReturnType<typeof useTranslations>;
}) {
  const locale = useLocale();
  return (
    <>
      {route.legs.map((leg, i) => {
        const legStartMeters = route.legs
          .slice(0, i)
          .reduce((sum, previous) => sum + previous.steps.reduce((m, s) => m + s.distance, 0), 0);
        const legCountries = stepCountries(leg.steps, legStartMeters, routeCountries, country);
        const fromLabel = waypointLabels[i] || t("origin");
        const toLabel = waypointLabels[i + 1] || t("destination");
        const legDist = formatOverviewDistance(leg.distance, units, locale);
        const isExpanded = expandedLegs.has(i);

        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: legs have no stable id
          <Box key={i}>
            <ClickableRow
              aria-expanded={isExpanded}
              onClick={() => toggleLeg(i)}
              sx={{
                display: "flex",
                alignItems: "center",
                gap: 1,
                borderRadius: 0,
                px: 2,
                py: 1.25,
                bgcolor: "action.hover",
                "&:hover": { bgcolor: "action.selected" },
                transition: transitionFor("background-color"),
                borderTop: "1px solid",
                borderColor: "divider",
              }}
            >
              <ExpandMoreIcon
                fontSize="small"
                sx={{
                  transform: isExpanded ? "rotate(0deg)" : "rotate(-90deg)",
                  transition: transitionFor("transform"),
                  color: "text.secondary",
                  flexShrink: 0,
                }}
              />
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography
                  variant="body2"
                  noWrap
                  sx={{
                    fontWeight: 600,
                  }}
                >
                  {fromLabel} → {toLabel}
                </Typography>
                <Typography
                  variant="caption"
                  sx={{
                    color: "text.secondary",
                  }}
                >
                  {formatDuration(leg.duration, locale)} ({legDist})
                </Typography>
              </Box>
            </ClickableRow>
            <Collapse in={isExpanded}>
              <Box sx={{ px: 2, py: 1 }}>
                <Typography
                  variant="body2"
                  sx={{
                    fontWeight: 700,
                  }}
                >
                  {fromLabel}
                </Typography>
              </Box>
              {leg.steps.map((step, j) =>
                step.maneuver?.type === "arrive" ? null : (
                  <StepRow
                    // biome-ignore lint/suspicious/noArrayIndexKey: steps have no stable id
                    key={j}
                    instruction={step.instruction}
                    distance={step.distance}
                    duration={step.duration}
                    units={units}
                    lanes={step.lanes}
                    maneuver={stepManeuver(leg.steps, j)}
                    sign={step.sign}
                    country={legCountries[j]}
                  />
                ),
              )}
              <Box sx={{ px: 2, py: 1 }}>
                <Typography
                  variant="body2"
                  sx={{
                    fontWeight: 700,
                  }}
                >
                  {toLabel}
                </Typography>
              </Box>
            </Collapse>
          </Box>
        );
      })}
    </>
  );
}
