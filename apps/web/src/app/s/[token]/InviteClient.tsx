"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import {
  CALLER_SHOWS_ERRORS,
  isApiClientError,
  PANEL,
  type PublicInvite,
  useAcceptListInvite,
  useSavedPlacesStore,
  useSession,
  useSidebarStore,
} from "@openmapx/core";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { AuthDialog } from "@/components/auth/AuthDialog";
import { useSavedListName } from "@/components/panels/saved/useSavedListName";
import { PageFrame } from "@/components/ui/PageFrame";
import { resolveListIcon } from "@/lib/listIcon";

/** An invitation to a list. The reader needs an account to add it to their own lists. */
export function InviteClient({ invite, token }: { invite: PublicInvite; token: string }) {
  const t = useTranslations("share");
  const resolveListName = useSavedListName();
  const router = useRouter();
  const { data: session, isPending } = useSession();
  const accept = useAcceptListInvite(CALLER_SHOWS_ERRORS);
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState<"inviteOwnList" | "inviteFailed" | null>(null);

  const handleAccept = () => {
    setError(null);
    accept.mutate(token, {
      onSuccess: ({ listId }) => {
        useSavedPlacesStore.getState().setActiveTab("lists");
        useSavedPlacesStore.getState().selectList(listId);
        useSidebarStore.getState().openSidebar(PANEL.SAVED);
        router.push("/");
      },
      onError: (failure) => {
        const status = isApiClientError(failure) ? failure.status : undefined;
        // Withdrawn or accepted elsewhere since the page loaded: show what the link says now.
        if (status === 404) router.refresh();
        else setError(status === 409 ? "inviteOwnList" : "inviteFailed");
      },
    });
  };

  return (
    <PageFrame centered>
      <Typography component="h1" variant="h5" sx={{ fontWeight: 700, mb: 2 }}>
        {t("inviteTitle", { owner: invite.ownerName })}
      </Typography>
      <Box sx={{ display: "flex", justifyContent: "center", alignItems: "center", gap: 1 }}>
        {resolveListIcon(invite.icon, 24)}
        <Typography variant="h6" component="p" sx={{ overflowWrap: "anywhere", minWidth: 0 }}>
          {resolveListName(invite.name)}
        </Typography>
      </Box>
      <Typography variant="body1" sx={{ color: "text.secondary", mt: 2, mb: 3 }}>
        {t("inviteBody", { owner: invite.ownerName })}
      </Typography>
      {session?.user ? (
        <Button variant="contained" onClick={handleAccept} disabled={accept.isPending}>
          {t("inviteAccept")}
        </Button>
      ) : (
        <Button variant="contained" onClick={() => setSigningIn(true)} disabled={isPending}>
          {t("inviteSignIn")}
        </Button>
      )}
      {error && (
        <Alert severity="error" sx={{ mt: 2, textAlign: "left" }}>
          {t(error)}
        </Alert>
      )}
      <AuthDialog
        open={signingIn}
        onClose={() => setSigningIn(false)}
        callbackPath={`/s/${token}`}
      />
    </PageFrame>
  );
}
