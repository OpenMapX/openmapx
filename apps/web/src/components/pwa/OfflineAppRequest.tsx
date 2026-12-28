"use client";

import { useLocale } from "next-intl";
import { useEffect } from "react";
import { requestOfflineApp } from "@/lib/offlineAppRequest";
import { OFFLINE_PACKAGE_CHANGED_EVENT } from "@/lib/offlineAreas/packageDownload";

/** Asks for the copy of the app that opens without a connection, on every visit and when the downloaded areas change. */
export function OfflineAppRequest(): null {
  const language = useLocale();

  useEffect(() => {
    // Unreadable storage says nothing about the areas, so the copy stays as it is.
    const request = () => void requestOfflineApp(language).catch(() => {});
    request();
    window.addEventListener(OFFLINE_PACKAGE_CHANGED_EVENT, request);
    return () => window.removeEventListener(OFFLINE_PACKAGE_CHANGED_EVENT, request);
  }, [language]);

  return null;
}
