import { OFFLINE_PACKAGE_CHANGED_EVENT } from "./packageDownload";

/** A window beside another one is focused, not shown. */
const EVENTS = [OFFLINE_PACKAGE_CHANGED_EVENT, "focus", "visibilitychange"];

/**
 * Calls `look` whenever the downloaded areas can have changed: in this window,
 * and in another one when the person returns from it. Returns how to stop.
 */
export function onOfflineAreaVisit(look: () => void): () => void {
  const visit = () => {
    if (document.visibilityState === "visible") look();
  };
  for (const event of EVENTS) window.addEventListener(event, visit);
  return () => {
    for (const event of EVENTS) window.removeEventListener(event, visit);
  };
}
