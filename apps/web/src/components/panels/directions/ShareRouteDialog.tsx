"use client";

import Button from "@mui/material/Button";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Typography from "@mui/material/Typography";
import {
  CALLER_SHOWS_ERRORS,
  encodeJourneyIntent,
  journeyDraft,
  useCreateShare,
  useDirectionsStore,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ShareLinkCreated } from "@/components/share/ShareLinkCreated";
import Dialog from "@/components/ui/Dialog";

/** Reads the current directions inputs and mints a revocable snapshot link. */
export function ShareRouteDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useTranslations("share");
  const tCommon = useTranslations("common");
  const [mintedToken, setMintedToken] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const createShare = useCreateShare(CALLER_SHOWS_ERRORS);

  const handleCreate = () => {
    setError(false);
    const route = encodeJourneyIntent(journeyDraft(useDirectionsStore.getState()));
    if (!route) {
      setError(true);
      return;
    }
    createShare.mutate(
      { targetType: "route", route },
      {
        onSuccess: (result) => setMintedToken(result.token),
        onError: () => setError(true),
      },
    );
  };

  const handleClose = () => {
    setMintedToken(null);
    setError(false);
    onClose();
  };

  return (
    <Dialog open={open} onClose={handleClose} fullWidth maxWidth="xs">
      <DialogTitle>{t("shareRoute")}</DialogTitle>
      <DialogContent>
        {mintedToken ? (
          <ShareLinkCreated token={mintedToken} />
        ) : (
          <>
            <Button
              fullWidth
              variant="contained"
              onClick={handleCreate}
              disabled={createShare.isPending}
              sx={{ textTransform: "none" }}
            >
              {t("createLink")}
            </Button>
            {error && (
              <Typography variant="caption" sx={{ color: "error.main", display: "block", mt: 0.5 }}>
                {t("createFailed")}
              </Typography>
            )}
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={handleClose} sx={{ textTransform: "none" }}>
          {tCommon("close")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
