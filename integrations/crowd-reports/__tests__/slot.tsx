import type { ReactNode } from "react";
import { IntegrationSlotContext } from "@/extension-runtime/slotContext";

/** Renders its children as the crowd-reports map layer, which its hooks resolve their messages and storage from. */
export function CrowdReportsSlot({ children }: { children: ReactNode }) {
  return (
    <IntegrationSlotContext.Provider
      value={{ integrationId: "crowd-reports", slot: "mapLayer", filesBase: null }}
    >
      {children}
    </IntegrationSlotContext.Provider>
  );
}
