"use client";
import { prefixedStorageKey } from "@openmapx/core";
import { useContext, useEffect } from "react";
import { AdminDraftContext } from "@/lib/admin/AdminDraftProvider";

/** Where a reviewed platform preview is kept for one API and actor. */
export const platformPreviewStorageKey = (apiUrl: string, actorId: string) =>
  prefixedStorageKey("adminPlatformPreview", `${apiUrl}:${actorId}:deployment`);

const entryId = JSON.stringify([`platform:deployment`, "platform-v1"]);
/** Retained metadata belongs to its ordinary draft, including while its topic is closed. */
export function PlatformPreviewLifecycle({ apiUrl, actorId }: { apiUrl: string; actorId: string }) {
  const store = useContext(AdminDraftContext);
  useEffect(
    () =>
      store?.subscribeDiscard(({ id, reason }) => {
        if (reason === "reauthentication") return;
        if (!id || id === entryId) {
          try {
            sessionStorage.removeItem(platformPreviewStorageKey(apiUrl, actorId));
          } catch {
            /* A missing storage area cannot keep a local reviewed form alive. */
          }
        }
      }),
    [store, apiUrl, actorId],
  );
  return null;
}
export function usePlatformPreviewDiscard(discard: () => void) {
  const store = useContext(AdminDraftContext);
  useEffect(
    () =>
      store?.subscribeDiscard(({ id, reason }) => {
        if (reason !== "reauthentication" && (!id || id === entryId)) discard();
      }),
    [store, discard],
  );
}
