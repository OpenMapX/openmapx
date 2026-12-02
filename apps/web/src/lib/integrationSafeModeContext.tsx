"use client";

import { createContext, useContext } from "react";

/**
 * Whether the API runs in safe mode, as the public integration metadata says.
 * False until the metadata arrives: in safe mode the payload holds no
 * installed integration, so nothing waits on this flag to stay safe.
 */
const IntegrationSafeModeContext = createContext(false);

export const IntegrationSafeModeProvider = IntegrationSafeModeContext.Provider;

export function useIntegrationSafeMode(): boolean {
  return useContext(IntegrationSafeModeContext);
}
