"use client";

import { useNavigationStore, useSession } from "@openmapx/core";
import { useEffect } from "react";
import { useMobileRuntimeContext } from "../../mobile/MobileRuntimeProvider";
import { settledOwner } from "./tripOwner";

/** How soon the session is asked again when it could not end a share. */
const RETRY_MS = 5_000;

/** The link whose share this page itself ended last, so that nobody is told it was lost. */
export const endedByPage: { token: string | null } = { token: null };

/** Ends the share of the trip under way once its account is not signed in any more. The trip goes on. */
export function ArrivalShareGuard() {
  const { commands, state } = useMobileRuntimeContext();
  const signedIn = settledOwner(useSession());
  const token = useNavigationStore((s) => s.sharing?.token);
  const ownerId = useNavigationStore((s) => s.sharing?.ownerId);
  // In the installed app the session hears nothing before the bridge is ready.
  const ready = state === "browser" || state === "native-compatible";

  useEffect(() => {
    if (!commands || !ready || !token || signedIn === undefined || signedIn === ownerId) return;
    endedByPage.token = token;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let over = false;
    const end = async () => {
      await commands.share({ action: "end", token }).catch(() => {
        if (!over) retry = setTimeout(end, RETRY_MS);
      });
    };
    void end();
    return () => {
      over = true;
      clearTimeout(retry);
    };
  }, [commands, ready, token, ownerId, signedIn]);

  return null;
}
