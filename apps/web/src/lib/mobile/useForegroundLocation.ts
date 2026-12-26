"use client";

import { useCallback, useRef } from "react";
import {
  browserForegroundFix,
  type ForegroundLocationOptions,
  type ForegroundLocationResult,
  nativeForegroundFix,
} from "./foregroundLocation";
import { useMobileRuntimeContext } from "./MobileRuntimeProvider";

/**
 * The one-fix adapter every "where am I" button uses.
 *
 * Routes to the browser or the installed app, and never to both: a page that
 * fell back to browser geolocation when the app could not answer would be a
 * second source of positions beside the app's own.
 */
export function useForegroundLocation() {
  // Only what decides where a fix comes from: the map is built from this
  // function, so it must not change with anything else in the runtime context.
  const { isInstalledShell, client, state } = useMobileRuntimeContext();
  const counter = useRef(0);

  return useCallback(
    async (options: ForegroundLocationOptions = {}): Promise<ForegroundLocationResult> => {
      if (!isInstalledShell) return browserForegroundFix(options);
      if (!client || state !== "native-compatible") {
        return { status: "unavailable" };
      }
      counter.current += 1;
      // Per-request so a slow answer to an abandoned request cannot move the map
      // under someone who has since asked again.
      const requestId = `fix-${counter.current}`;
      return nativeForegroundFix(client, requestId, options);
    },
    [isInstalledShell, client, state],
  );
}
