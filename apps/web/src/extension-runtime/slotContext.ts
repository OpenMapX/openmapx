"use client";

import { type Context, createContext, useContext } from "react";

export type SlotName = "mapLayer" | "legend" | "panel" | "mapControl";

export interface IntegrationSlotValue {
  integrationId: string;
  slot: SlotName;
  /** `<apiBase>/api/integration-files/<id>/<digest>`, or null when the integration ships no files. */
  filesBase: string | null;
}

export const IntegrationSlotContext: Context<IntegrationSlotValue | null> =
  createContext<IntegrationSlotValue | null>(null);

/** The integration whose slot component is rendering; SDK hooks that act for it read this. */
export function useIntegrationSlot(): IntegrationSlotValue {
  const slot = useContext(IntegrationSlotContext);
  if (!slot) throw new Error("This hook works only inside an integration's slot component");
  return slot;
}
