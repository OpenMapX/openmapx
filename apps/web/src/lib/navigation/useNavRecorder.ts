"use client";

import {
  type FixInput,
  NAV_RECORDING_VERSION,
  type NavRecording,
  type RecordedReroute,
  useNavigationStore,
} from "@openmapx/core";
import type { Route, TravelMode } from "@openmapx/provider-kit/routing";
import { useCallback, useEffect, useRef } from "react";
import { downloadFile } from "../downloadFile";
import { useNavRecordingStore } from "./navRecordingStore";

interface Buffer {
  startedAtMs: number;
  mode: TravelMode;
  route: Route;
  lastRoute: Route;
  reroutes: RecordedReroute[];
  fixes: FixInput[];
  followsTrack: boolean;
}

function assemble(b: Buffer): NavRecording {
  return {
    version: NAV_RECORDING_VERSION,
    startedAtMs: b.startedAtMs,
    mode: b.mode,
    route: b.route,
    reroutes: b.reroutes,
    fixes: b.fixes,
    ...(b.followsTrack && { followsTrack: true }),
  };
}

/** Prompt a download of the recording as pretty-printed JSON. */
function download(rec: NavRecording): void {
  const blob = new Blob([JSON.stringify(rec, null, 2)], { type: "application/json" });
  void downloadFile(blob, `nav-recording-${rec.startedAtMs}.json`);
}

/**
 * Capture the live navigation fix stream into a downloadable {@link NavRecording}
 * while {@link useNavRecordingStore} is recording. Returns a `capture(fix)` to
 * call for each position of the device; tracks route swaps as reroute boundaries.
 * When recording stops, the buffered session is downloaded as JSON.
 */
export function useNavRecorder(): (fix: FixInput) => void {
  const recording = useNavRecordingStore((s) => s.recording);
  const setFixCount = useNavRecordingStore((s) => s.setFixCount);
  const bufferRef = useRef<Buffer | null>(null);

  // Reset the buffer when recording starts; download it when recording stops.
  useEffect(() => {
    if (recording) {
      bufferRef.current = null;
    } else if (bufferRef.current && bufferRef.current.fixes.length > 0) {
      download(assemble(bufferRef.current));
      bufferRef.current = null;
    }
  }, [recording]);

  // Flush any in-progress recording on unmount. Ending navigation ("End", or End
  // from the arrival card) unmounts the nav view — and this recorder — without
  // ever flipping `recording` to false, so without this the drive recorded right
  // up to the end would be silently lost.
  useEffect(
    () => () => {
      if (bufferRef.current && bufferRef.current.fixes.length > 0) {
        download(assemble(bufferRef.current));
        bufferRef.current = null;
      }
    },
    [],
  );

  return useCallback(
    (fix) => {
      const { route, mode, followsTrack } = useNavigationStore.getState();
      if (!route || !useNavRecordingStore.getState().recording) return;
      let b = bufferRef.current;
      if (!b) {
        b = {
          startedAtMs: fix.timestampMs,
          mode,
          route,
          lastRoute: route,
          reroutes: [],
          fixes: [],
          followsTrack,
        };
        bufferRef.current = b;
      } else if (route !== b.lastRoute) {
        // A new route object means a reroute / stop-add applied; mark the
        // boundary at the current fix count so replay can swap routes there.
        b.reroutes.push({ afterFixCount: b.fixes.length, route });
        b.lastRoute = route;
      }
      b.fixes.push(fix);
      setFixCount(b.fixes.length);
    },
    [setFixCount],
  );
}
