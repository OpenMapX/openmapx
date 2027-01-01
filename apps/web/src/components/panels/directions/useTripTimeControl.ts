import {
  toDateTimeLocalString,
  tzDiffMinutes,
  tzOffsetLabel,
  useDirectionsStore,
  viewerTimeZone,
  zonedWallClockToInstant,
} from "@openmapx/core";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { TimeMode } from "./TimeModePicker";
import { useTripClockZones, wallClockAt } from "./tripClock";

/** A chosen time on the clock of the stop it applies to. */
export interface TripTime {
  /** Wall clock there, `YYYY-MM-DDTHH:mm`. */
  clock: string;
  at: Date;
  timeZone: string;
  /** That clock's UTC offset, when the viewer keeps another one. */
  foreignOffset?: string;
}

function tripTimeAt(at: Date, timeZone: string): TripTime {
  return {
    clock: wallClockAt(at, timeZone),
    at,
    timeZone,
    ...(tzDiffMinutes(at, viewerTimeZone(), timeZone) && {
      foreignOffset: tzOffsetLabel(at, timeZone) ?? undefined,
    }),
  };
}

/**
 * The depart/arrive choice of the active trip. Transit and the ground modes keep
 * separate times in the store, transit as an instant and the ground modes as a
 * wall clock without a zone; this adapts the one shared picker to whichever flow
 * is active.
 */
export function useTripTimeControl(isTransitMode: boolean) {
  const {
    waypoints,
    transitTimeMode,
    transitDepartureTime,
    transitArrivalTime,
    timeMode,
    tripTime,
    setTransitTimeMode,
    setTransitDepartureTime,
    setTransitArrivalTime,
    setTimeMode,
    setTripTime,
  } = useDirectionsStore(
    useShallow((s) => ({
      waypoints: s.waypoints,
      transitTimeMode: s.transitTimeMode,
      transitDepartureTime: s.transitDepartureTime,
      transitArrivalTime: s.transitArrivalTime,
      timeMode: s.timeMode,
      tripTime: s.tripTime,
      setTransitTimeMode: s.setTransitTimeMode,
      setTransitDepartureTime: s.setTransitDepartureTime,
      setTransitArrivalTime: s.setTransitArrivalTime,
      setTimeMode: s.setTimeMode,
      setTripTime: s.setTripTime,
    })),
  );
  const [pickerOpen, setPickerOpen] = useState(false);

  const zones = useTripClockZones(waypoints);
  const zoneFor = (timed: TimeMode) => (timed === "arrive" ? zones.arrive : zones.depart);

  const mode: TimeMode = isTransitMode ? transitTimeMode : timeMode;
  const timeZone = zoneFor(mode);
  const transitValue = mode === "arrive" ? transitArrivalTime : transitDepartureTime;
  const at = isTransitMode
    ? transitValue
    : tripTime && zonedWallClockToInstant(timeZone, toDateTimeLocalString(tripTime));
  const value = mode !== "now" && at instanceof Date ? tripTimeAt(at, timeZone) : null;

  const changeMode = (next: TimeMode) => {
    const now = wallClockAt(new Date(), zoneFor(next));
    if (!isTransitMode) {
      setTimeMode(next);
      if (next !== "now" && !tripTime) setTripTime(new Date(now));
      return;
    }
    setTransitTimeMode(next);
    if (next === "now") {
      setTransitDepartureTime("now");
      setTransitArrivalTime(null);
    } else if (next === "depart" && !(transitDepartureTime instanceof Date)) {
      setTransitDepartureTime(zonedWallClockToInstant(zoneFor(next), now) ?? new Date());
    } else if (next === "arrive" && !transitArrivalTime) {
      setTransitArrivalTime(zonedWallClockToInstant(zoneFor(next), now) ?? new Date());
    }
  };

  const changeClock = (clock: string) => {
    if (!isTransitMode) {
      setTripTime(new Date(clock));
      return;
    }
    const chosen = zonedWallClockToInstant(timeZone, clock);
    if (!chosen) return;
    if (transitTimeMode === "depart") setTransitDepartureTime(chosen);
    else setTransitArrivalTime(chosen);
  };

  return {
    mode,
    value,
    pickerOpen,
    togglePicker: () => setPickerOpen((open) => !open),
    changeMode,
    changeClock,
  };
}
