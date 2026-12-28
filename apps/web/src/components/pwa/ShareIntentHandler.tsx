"use client";

import { PANEL, useDirectionsStore, useSearchStore, useSidebarStore } from "@openmapx/core";
import { MAP_INTENT_PARAMS } from "@openmapx/core/map-link-params";
import { classifySharedText } from "@openmapx/core/navigation";
import { useSearchParams } from "next/navigation";
import { useEffect } from "react";
import { DEEPLINK_OPEN_EVENT } from "@/lib/deepLink";
import { openTripFrom } from "@/stores/sharedTripStore";
import { SharedTripNotice } from "./SharedTripNotice";

// SearchBar isn't a panel — it's a floating bar driven by useSearchStore.
// Setting `isFocused: true` makes the dropdown open as if the user tapped it.

const CONSUMED = [MAP_INTENT_PARAMS.query, MAP_INTENT_PARAMS.geo, MAP_INTENT_PARAMS.action];

/**
 * Handles incoming intents from PWA features:
 *
 * - `?query=<text>` — Web Share Target dispatched via /share, or a native map intent;
 *   a train connection in it opens in directions
 * - `?geo=<URI>` — `geo:` protocol handler (RFC 5870)
 * - `?action=search|directions` — manifest shortcuts
 *
 * The corresponding params are consumed once on mount and stripped from the
 * URL so they don't leak into the deep-link state encoded by DeepLinkManager.
 */
export function ShareIntentHandler() {
  const params = useSearchParams();
  useEffect(() => {
    const consume = () => {
      // Native warm links use replaceState plus this app's update event;
      // Next's search-param hook alone does not observe that delivery.
      const current = new URLSearchParams(window.location.search);
      const text = current.get(MAP_INTENT_PARAMS.query);
      const geo = current.get(MAP_INTENT_PARAMS.geo);
      const action = current.get(MAP_INTENT_PARAMS.action);
      if (!text && !geo && !action) return;

      const received = text || (geo && decodedGeoUri(geo)) || "";
      const shared = openTripFrom(received) ? new URLSearchParams() : readSharedText(received);
      const query = shared.get(MAP_INTENT_PARAMS.query);
      shared.delete(MAP_INTENT_PARAMS.query);
      const link = [...shared];

      // Strip the consumed params from the URL.
      const url = new URL(window.location.href);
      for (const key of CONSUMED) url.searchParams.delete(key);
      for (const [key] of link) url.searchParams.delete(key);
      for (const [key, value] of link) url.searchParams.append(key, value);
      window.history.replaceState(
        window.history.state,
        "",
        `${url.pathname}${url.search}${url.hash}`,
      );

      if (query) {
        useSearchStore.getState().setQuery(query);
        useSearchStore.getState().setIsFocused(true);
      }
      if (action === "directions") {
        useDirectionsStore.getState().open();
        useSidebarStore.getState().openSidebar(PANEL.DIRECTIONS);
      } else if (action === "search") {
        useSearchStore.getState().setIsFocused(true);
      }
      if (link.length > 0) window.dispatchEvent(new Event(DEEPLINK_OPEN_EVENT));
    };
    if (CONSUMED.some((key) => params.has(key))) consume();
    window.addEventListener(DEEPLINK_OPEN_EVENT, consume);
    return () => window.removeEventListener(DEEPLINK_OPEN_EVENT, consume);
  }, [params]);

  return <SharedTripNotice />;
}

/**
 * A text handed over by another app as map link parameters: those of the
 * position in it, or else `query` with words for the search box.
 */
function readSharedText(text: string): URLSearchParams {
  const intent = classifySharedText(text, { webOrigin: window.location.origin });
  return new URLSearchParams(
    intent.kind === "map"
      ? intent.query
      : { [MAP_INTENT_PARAMS.query]: text.replace(/\s+/g, " ").trim() },
  );
}

/** Some platforms URL-encode the whole URI once more than the address needs. */
function decodedGeoUri(value: string): string {
  try {
    return /%3A|%2C/i.test(value) ? decodeURIComponent(value) : value;
  } catch {
    return value;
  }
}
