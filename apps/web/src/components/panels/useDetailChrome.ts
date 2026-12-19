"use client";

import { type ReactNode, useContext, useEffect } from "react";
import { DetailChromeContext } from "./sheet/mobileSheetShared";

/** Registers a pinned header and/or docked footer for the mobile sheet host. */
export function useDetailChrome(header: ReactNode, footer: ReactNode) {
  const api = useContext(DetailChromeContext);
  useEffect(() => {
    api?.setHeader(header);
    return () => api?.setHeader(null);
  }, [api, header]);
  useEffect(() => {
    api?.setFooter(footer);
    return () => api?.setFooter(null);
  }, [api, footer]);
}

/**
 * Registers an optional docked footer only while `footer` is non-null, so
 * non-docked siblings do not overwrite another card's active dock.
 */
export function useDetailFooter(footer: ReactNode) {
  const api = useContext(DetailChromeContext);
  useEffect(() => {
    if (!api || !footer) return;
    api.setFooter(footer);
    return () => api.setFooter(null);
  }, [api, footer]);
}
