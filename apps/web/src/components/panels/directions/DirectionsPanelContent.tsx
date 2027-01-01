"use client";

import Box from "@mui/material/Box";
import Divider from "@mui/material/Divider";
import type { TravelMode } from "@openmapx/core";
import { useDirectionsStore } from "@openmapx/core";
import { snapshotContributors } from "@openmapx/mobility-core/contributors";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { PhoneWaypointCard } from "@/components/panels/directions/PhoneWaypointCard";
import { RouteOptions } from "@/components/panels/directions/RouteOptions";
import { TimeModePicker } from "@/components/panels/directions/TimeModePicker";
import { WaypointList, waypointPlaceholder } from "@/components/panels/directions/WaypointList";
import { WaypointScheduleDialog } from "@/components/panels/directions/WaypointScheduleDialog";
import { useExpandOnBackgroundTap, useMobileSheet } from "@/components/panels/sheet/sheetState";
import { AttributionDetailsGroup } from "@/components/ui/AttributionDetailsGroup";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { BottomNotice } from "@/components/ui/BottomNotice";
import { additionalCredits } from "@/lib/attributionCredits";
import { DirectionsPanelHeader } from "./DirectionsPanelHeader";
import { DirectionsResults } from "./DirectionsResults";
import { GroundRouteDetails } from "./GroundRouteResults";
import { MissingStopNote } from "./MissingStopNote";
import { OptimizeStopsRow } from "./OptimizeStopsRow";
import { openTransitItinerary, TransitItineraryDetails } from "./TransitItineraryResults";
import { DrivingKindRow, TravelModeRow, travelModeButtons } from "./TravelModeRow";
import { TripTimeChip } from "./TripTimeChip";
import { useDirectionsDetailsNavigation } from "./useDirectionsDetailsNavigation";
import { useGroundDirectionsPlan } from "./useGroundDirectionsPlan";
import { useOptimizeStops } from "./useOptimizeStops";
import { useReleaseUnavailablePin, useRouteRecovery } from "./useRouteRecovery";
import { useTransitDirectionsPlan } from "./useTransitDirectionsPlan";
import { useTripTimeControl } from "./useTripTimeControl";
import { useWaypointFields } from "./useWaypointFields";
import { WaypointSuggestions } from "./WaypointSuggestions";

export function DirectionsPanelContent() {
  const t = useTranslations("directions");
  const tc = useTranslations("common");
  const locale = useLocale();
  const { inSheet } = useMobileSheet();
  const expandOnBackgroundTap = useExpandOnBackgroundTap();
  const { waypoints, mode, isEvMode } = useDirectionsStore(
    useShallow((s) => ({ waypoints: s.waypoints, mode: s.mode, isEvMode: s.isEvMode })),
  );
  const transitOptions = useDirectionsStore(
    useShallow((s) => ({
      timeMode: s.transitTimeMode,
      transitDepartureTime: s.transitDepartureTime,
      transitArrivalTime: s.transitArrivalTime,
      transitPreferredModes: s.transitPreferredModes,
      transitRoutePreference: s.transitRoutePreference,
      transitAccessMode: s.transitAccessMode,
      wheelchairRequired: s.wheelchairRequired,
      maxTransfers: s.maxTransfers,
      transferBuffer: s.transferBuffer,
      requireBikeTransport: s.requireBikeTransport,
      bikeHillPreference: s.bikeHillPreference,
      deutschlandticketOnly: s.deutschlandticketOnly,
    })),
  );
  const isTransitMode = mode === "transit";
  const ground = useGroundDirectionsPlan();
  const transit = useTransitDirectionsPlan({
    enabled: isTransitMode,
    waypoints,
    ...transitOptions,
  });
  const details = useDirectionsDetailsNavigation();
  const fields = useWaypointFields();
  const time = useTripTimeControl(isTransitMode);
  const [showOptions, setShowOptions] = useState(false);
  const [snackbar, setSnackbar] = useState<string | null>(null);
  // Lives here rather than in its row, which unmounts while a details view is open.
  const optimizeStops = useOptimizeStops(setSnackbar);

  const [openedSelection, setOpenedSelection] = useState<typeof transit.selectionToOpen>(null);
  if (openedSelection !== transit.selectionToOpen) {
    setOpenedSelection(transit.selectionToOpen);
    if (transit.selectionToOpen) {
      details.openTransit({
        identity: transit.selectionToOpen.queryIdentity,
        itinerary: transit.selectionToOpen.itinerary,
      });
    }
  }

  const switchMode = (nextMode: TravelMode) => {
    useDirectionsStore.getState().setMode(nextMode);
    details.leave();
  };
  useReleaseUnavailablePin(
    ground.directionsQuery.isError ? ground.groundRequest.provider : undefined,
    () => setSnackbar(t("engineUnavailable")),
  );
  const recovery = useRouteRecovery({
    focusWaypoint: fields.focusWaypoint,
    switchMode,
    // An empty answer names its engine; a failed one is known only when it was pinned.
    failedEngine: ground.directionsQuery.isError
      ? ground.groundRequest.provider
      : ground.directionsQuery.data?.provider,
  });

  const transitDetails = openTransitItinerary(transit, details);
  if (transitDetails) {
    return (
      <TransitItineraryDetails transit={transit} itinerary={transitDetails} details={details} />
    );
  }
  const detailed = ground.evTrip ? ground.ev.data : ground.displayed;
  if (details.routeIndex !== null && detailed?.routes[details.routeIndex]) {
    return (
      <AttributionDetailsGroup shareNotices="journey" placement="footer" label={tc("dataSources")}>
        <GroundRouteDetails
          displayed={detailed}
          routeIndex={details.routeIndex}
          waypoints={ground.evTrip?.waypoints ?? waypoints}
          stopAttributions={ground.evTrip?.stopAttributions}
          allowAlternatives={!ground.scheduleRequest && !ground.multiStop}
          onBack={details.closeRoute}
        />
      </AttributionDetailsGroup>
    );
  }

  const modeButtons = travelModeButtons({
    mode,
    activeRecord: isTransitMode ? transit.itineraries[0] : ground.directions.data?.routes[0],
    activeLoading: isTransitMode ? transit.planQuery.isLoading : ground.directionsQuery.isLoading,
    cachedDuration: ground.cachedDuration,
    locale,
  });
  const modeCredits = snapshotContributors(...modeButtons.map((b) => b.contributors));
  // Rows that describe driving the route yourself (time picker, avoid options,
  // share, optimize) do not apply when someone else is doing the driving.
  const hidesRouteControls = mode === "flying" || mode === "ride";
  // In a phone's sheet the driving switch and the departure time share a row.
  const timeInModeRow = inSheet && mode === "driving";
  const timeChip = (
    <TripTimeChip
      mode={time.mode}
      travelMode={mode}
      value={time.value}
      open={time.pickerOpen}
      onToggle={time.togglePicker}
    />
  );

  const waypointList = (
    <Box ref={fields.listRef}>
      <WaypointList
        waypoints={waypoints}
        inputValues={fields.inputValues}
        onInputChange={fields.onInputChange}
        onFocus={fields.onFocus}
        onBlur={fields.onBlur}
        onReorder={useDirectionsStore.getState().reorderWaypoints}
        onAdd={useDirectionsStore.getState().addWaypoint}
        onRemove={fields.onRemove}
        onReverse={useDirectionsStore.getState().reverseWaypoints}
        onUseMyLocation={fields.onUseMyLocation}
        onEditSchedule={isEvMode || mode === "flying" ? undefined : fields.editSchedule}
        isEvMode={isEvMode}
        inputProps={inSheet ? undefined : fields.inputProps}
        onFieldPress={inSheet ? fields.openStopSearch : undefined}
        t={t}
      />
    </Box>
  );
  const missingIndex = waypoints.findIndex((stop) => !stop.coords);
  const missingStop = waypoints[missingIndex];
  const replacedLabel = missingStop && fields.replacedStop(missingStop.id)?.label;
  const typedText = fields.inputValues[missingIndex]?.trim();
  // Flying and ride modes show their own form while a stop is missing.
  const missingStopNote = missingStop && (!hidesRouteControls || typedText || replacedLabel) && (
    <MissingStopNote
      text={
        typedText
          ? t("chooseTypedStop", { text: typedText })
          : waypointPlaceholder(t, missingIndex, waypoints.length)
      }
      replacedLabel={replacedLabel}
      onKeepReplaced={() => fields.restoreStop(missingIndex)}
    />
  );
  const scheduleIndex = fields.scheduleEditIndex;
  const scheduleWaypoint = scheduleIndex !== null ? waypoints[scheduleIndex] : undefined;

  return (
    // Tapping the collapsed sheet's background opens it to mid. Keyboard users
    // change the sheet's height from the focusable sheet itself.
    // biome-ignore lint/plugin/noClickableLayoutElement: background tap, not an action
    <Box onClick={expandOnBackgroundTap}>
      <DirectionsPanelHeader
        showRouteControls={!hidesRouteControls}
        canShare={ground.allWaypointsFilled}
        optionsOpen={showOptions}
        onToggleOptions={() => setShowOptions((v) => !v)}
        onNotify={setSnackbar}
      />
      <TravelModeRow buttons={modeButtons} onSelect={switchMode} />
      {mode === "driving" && (
        <DrivingKindRow
          isEvMode={isEvMode}
          hasStops={waypoints.some(
            (stop, index) =>
              stop.type === "waypoint" &&
              Boolean(
                stop.coords || stop.schedule || stop.label || fields.inputValues[index]?.trim(),
              ),
          )}
          hasEndpointTimes={waypoints.some(
            ({ type, schedule }) =>
              type !== "waypoint" &&
              Boolean(schedule?.departAfter || schedule?.arriveBy || schedule?.fixedAt),
          )}
          arriveBy={time.mode === "arrive"}
          inSheet={inSheet}
          timeChip={timeInModeRow ? timeChip : null}
          onChange={(ev) => {
            useDirectionsStore.getState().setEvMode(ev);
            details.leave();
          }}
        />
      )}
      {/* Waypoint list with drag-and-drop: in the panel, or above the map on a phone. */}
      {inSheet ? <PhoneWaypointCard>{waypointList}</PhoneWaypointCard> : waypointList}
      <Box sx={{ position: "relative" }}>
        <Divider />
        {optimizeStops.allowed && (
          <OptimizeStopsRow
            waypoints={waypoints}
            mode={mode}
            allWaypointsFilled={ground.allWaypointsFilled}
            pending={optimizeStops.isPending}
            onOptimize={optimizeStops.optimize}
          />
        )}
        {/* Flight and ride modes render their own forms below, so this row is hidden. */}
        {!hidesRouteControls && !timeInModeRow && (
          <Box sx={{ display: "flex", alignItems: "center", px: 2, py: 1 }}>{timeChip}</Box>
        )}
        {!hidesRouteControls && time.pickerOpen && (
          <TimeModePicker
            travelMode={mode}
            allowArrival={!isEvMode}
            timeMode={time.mode}
            value={time.value}
            onTimeModeChange={time.changeMode}
            onClockChange={time.changeClock}
          />
        )}
        {showOptions && !hidesRouteControls && <RouteOptions />}
        <Divider />
        <AttributionDetailsGroup
          shareNotices="journey"
          placement="footer"
          label={tc("dataSources")}
        >
          <AttributionStrip inset attributions={modeCredits} />
          <DirectionsResults
            missingStopNote={missingStopNote}
            ground={{
              ...ground,
              routingAttributions: additionalCredits(ground.routingAttributions, modeCredits),
            }}
            transit={{
              ...transit,
              attributions: additionalCredits(transit.attributions, modeCredits),
            }}
            recovery={recovery}
            details={details}
            onNotify={setSnackbar}
          />
        </AttributionDetailsGroup>
        {fields.listOpen && !inSheet && (
          <WaypointSuggestions
            suggestions={fields.suggestions}
            shortfall={fields.shortfall}
            loading={fields.loading}
            query={fields.suggestionQuery}
            userLocation={fields.userLocation}
            highlightedIndex={fields.highlightedIndex}
            onHighlight={fields.highlightAt}
            onSelect={fields.selectSuggestion}
          />
        )}
      </Box>
      <BottomNotice
        open={snackbar !== null}
        autoHideDuration={3000}
        onClose={() => setSnackbar(null)}
        message={snackbar}
      />
      {scheduleIndex !== null && scheduleWaypoint?.coords && (
        <WaypointScheduleDialog
          open
          waypointLabel={scheduleWaypoint.label}
          coords={scheduleWaypoint.coords}
          schedule={scheduleWaypoint.schedule}
          onSave={(schedule) =>
            useDirectionsStore.getState().setWaypointSchedule(scheduleIndex, schedule)
          }
          onClose={() => fields.editSchedule(null)}
        />
      )}
    </Box>
  );
}
