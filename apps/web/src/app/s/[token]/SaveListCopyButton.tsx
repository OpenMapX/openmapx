"use client";

import Button from "@mui/material/Button";
import {
  coordinateId,
  type ImportPlacesInput,
  isApiClientError,
  type PublicListShare,
  useImportPlaces,
  useSavedLists,
  useSession,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useLayoutEffect, useRef, useState } from "react";
import { AuthDialog } from "@/components/auth/AuthDialog";
import { useSavedListName } from "@/components/panels/saved/useSavedListName";
import { nextImportChunk } from "@/lib/savedPlacesImport/nextImportChunk";
import { waitForRetry } from "@/lib/savedPlacesImport/waitForRetry";
import { useOpenSavedList } from "./useOpenSavedList";

/** Saves the shared places as a new list of the reader's own and opens it. */
export function SaveListCopyButton({ share, token }: { share: PublicListShare; token: string }) {
  const t = useTranslations("share");
  const resolveListName = useSavedListName();
  const { data: session, isPending } = useSession();
  // A new account gets its built-in lists with this first read, unless it already has a list.
  const lists = useSavedLists();
  const importPlaces = useImportPlaces({ waitForRetry });
  const openList = useOpenSavedList();
  const [signingIn, setSigningIn] = useState(false);

  const [remaining, setRemaining] = useState<ImportPlacesInput | null>(null);
  const copy = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => copy.current?.abort(), []);

  async function saveBatches({ target, places }: ImportPlacesInput) {
    copy.current = new AbortController();
    const { signal } = copy.current;
    let offset = 0;
    const copied = await importPlaces.runBatches(async (send) => {
      while (offset < places.length && !signal.aborted) {
        const chunk = nextImportChunk(target, places, offset);
        try {
          const { listId } = await send({ target, places: chunk, signal });
          target = { listId };
          offset += chunk.length;
        } catch (error) {
          // Resume in the same list unless it has since been deleted.
          if (!signal.aborted && "listId" in target) {
            setRemaining(
              isApiClientError(error) && error.status === 404
                ? null
                : { target, places: places.slice(offset) },
            );
          }
          return;
        }
      }
      return "listId" in target ? target.listId : undefined;
    });
    if (!copied || signal.aborted) return;
    // The app takes a list missing here for one that somebody else shares.
    await lists.refetch({ cancelRefetch: false });
    if (!signal.aborted) openList(copied);
  }

  const saveCopy = () =>
    void saveBatches(
      remaining ?? {
        // Own lists cannot start with "$", which marks the built-in ones.
        target: { name: resolveListName(share.name).replace(/^[$\s]+/, "") || t("sharedList") },
        places: share.places.map(({ name, address, placeId, lat, lng, ...place }) => ({
          ...place,
          lat,
          lng,
          name: name || coordinateId([lng, lat]),
          address: address ?? undefined,
          placeId: placeId ?? undefined,
        })),
      },
    );

  return (
    <>
      <Button
        variant="contained"
        size="small"
        // A saved copy stays that way: the app is opening, and another press would save a second one.
        disabled={isPending || lists.isLoading || importPlaces.isPending || importPlaces.isSuccess}
        onClick={session?.user ? saveCopy : () => setSigningIn(true)}
      >
        {remaining ? t("resumeCopy") : t("saveCopy")}
      </Button>
      <AuthDialog
        open={signingIn}
        onClose={() => setSigningIn(false)}
        callbackPath={`/s/${token}`}
        notice={t("saveCopySignIn")}
      />
    </>
  );
}
