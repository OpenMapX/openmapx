"use client";

import Button from "@mui/material/Button";
import {
  coordinateId,
  type PublicListShare,
  useImportPlaces,
  useSavedLists,
  useSession,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { AuthDialog } from "@/components/auth/AuthDialog";
import { useSavedListName } from "@/components/panels/saved/useSavedListName";
import { useOpenSavedList } from "./useOpenSavedList";

/** Saves the shared places as a new list of the reader's own and opens it. */
export function SaveListCopyButton({ share, token }: { share: PublicListShare; token: string }) {
  const t = useTranslations("share");
  const resolveListName = useSavedListName();
  const { data: session, isPending } = useSession();
  // A new account gets its built-in lists with this first read, unless it already has a list.
  const lists = useSavedLists();
  const importPlaces = useImportPlaces();
  const openList = useOpenSavedList();
  const [signingIn, setSigningIn] = useState(false);

  const saveCopy = () =>
    importPlaces.mutate(
      {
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
      {
        onSuccess: async ({ listId }) => {
          // The app takes a list missing here for one that somebody else shares.
          await lists.refetch({ cancelRefetch: false });
          openList(listId);
        },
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
        {t("saveCopy")}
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
