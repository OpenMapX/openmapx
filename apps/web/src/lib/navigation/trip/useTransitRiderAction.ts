"use client";
import { useNavigationStore } from "@openmapx/core";
import type { TransitRiderAction } from "@openmapx/core/navigation";
import { useMobileRuntimeContext } from "../../mobile/MobileRuntimeProvider";

/** Tells the trip what the rider did. */
export function useTransitRiderAction() {
  const { commands } = useMobileRuntimeContext();
  return async (action: TransitRiderAction) => {
    const { tripPlanId, transitProgress } = useNavigationStore.getState();
    if (!commands || tripPlanId === null) throw Error("unavailable");
    try {
      await commands.transitAction({
        ...action,
        actionId: crypto.randomUUID(),
        itineraryFingerprint: tripPlanId,
        expectedPhase: transitProgress?.phase ?? "walking",
      });
    } catch (error) {
      void commands.requestSnapshot();
      throw error;
    }
  };
}
