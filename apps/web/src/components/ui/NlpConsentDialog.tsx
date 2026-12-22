"use client";

import Button from "@mui/material/Button";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogContentText from "@mui/material/DialogContentText";
import DialogTitle from "@mui/material/DialogTitle";
import Link from "@mui/material/Link";
import { useTranslations } from "next-intl";
import Dialog from "@/components/ui/Dialog";

interface NlpConsentDialogProps {
  open: boolean;
  providers: string[];
  onAccept: () => void;
  onDecline: () => void;
}

export function NlpConsentDialog({ open, providers, onAccept, onDecline }: NlpConsentDialogProps) {
  const t = useTranslations("search");
  const menu = useTranslations("menu");
  const providerLabel = providers.join(", ");

  return (
    <Dialog open={open} onClose={onDecline} maxWidth="xs" fullWidth>
      <DialogTitle>{t("nlpConsentTitle")}</DialogTitle>
      <DialogContent>
        <DialogContentText sx={{ overflowWrap: "anywhere" }}>
          {t("nlpConsentBody", { provider: providerLabel })}
        </DialogContentText>
        <DialogContentText sx={{ mt: 2 }}>
          {t("nlpConsentChoice")}{" "}
          <Link href="/privacy" target="_blank" rel="noopener noreferrer">
            {menu("privacy")}
          </Link>
        </DialogContentText>
      </DialogContent>
      <DialogActions>
        <Button onClick={onDecline} variant="outlined">
          {t("noThanks")}
        </Button>
        <Button onClick={onAccept} variant="outlined">
          {t("enable")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
