"use client";

import { type FixInput, isLiveNavigationStatus, useNavigationStore } from "@openmapx/core";
import { useCallback, useEffect } from "react";
import { useMobileRuntimeContext } from "@/lib/mobile/MobileRuntimeProvider";
import { useLocationAccessStore } from "@/lib/navigation/locationAccessStore";
import { useNavRecordingStore } from "@/lib/navigation/navRecordingStore";
import { useNavSimStore } from "@/lib/navigation/navSimStore";
import type { PageTripChannel } from "@/lib/navigation/trip/pageTripChannel";
import { useNavRecorder } from "@/lib/navigation/useNavRecorder";
import { useSimulatedPosition } from "@/lib/navigation/useSimulatedPosition";
import { useWakeLock } from "@/lib/useWakeLock";
import { useWatchPosition } from "@/lib/useWatchPosition";

/**
 * What a live trip needs of the page that guides it: the position, and a screen
 * that stays on. In the installed app the app sees to both, so nothing is
 * mounted there that could watch or hold them a second time.
 */
export function PageTripRuntime() {
  const { pageTrip } = useMobileRuntimeContext();
  return pageTrip ? <Runtime pageTrip={pageTrip} /> : null;
}

function Runtime({ pageTrip }: { pageTrip: PageTripChannel }) {
  // The arrival card needs neither: the drive behind it is done.
  const live = useNavigationStore((s) => isLiveNavigationStatus(s.status));
  const ground = useNavigationStore((s) => s.kind === "ground");
  const keepScreenOn = useNavigationStore((s) => s.keepScreenOn);
  const simulated = useNavSimStore((s) => s.enabled) && ground;
  const replaying = useNavRecordingStore((s) => s.replay !== null);
  const capture = useNavRecorder();

  // The simulator is asked for in the address (`?navsim=1`).
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("navsim") === "1") {
      useNavSimStore.getState().setEnabled(true);
    }
  }, []);

  const locate = useCallback(
    (fix: FixInput) => {
      capture(fix);
      void pageTrip.locate(fix);
    },
    [capture, pageTrip],
  );

  // One source at a time: the device, the simulator, or a recording that is replayed.
  const denied = useWatchPosition(live && !simulated && !replaying, locate);
  useSimulatedPosition(live && !replaying, locate);
  useWakeLock(live && keepScreenOn);

  useEffect(() => {
    useLocationAccessStore.setState({ denied });
    return () => useLocationAccessStore.setState({ denied: false });
  }, [denied]);
  return null;
}
