"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogContentText from "@mui/material/DialogContentText";
import DialogTitle from "@mui/material/DialogTitle";
import TextField from "@mui/material/TextField";
import type { Review } from "@openmapx/core";
import { CALLER_SHOWS_ERRORS } from "@openmapx/core";
import { useReviewIdentity, useSubmitReview } from "@openmapx/mangrove-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import Dialog from "@/components/ui/Dialog";

interface Props {
  open: boolean;
  onClose: () => void;
  review: Review;
}

export function ReportAbuseDialog({ open, onClose, review }: Props) {
  const t = useTranslations("place");
  const tc = useTranslations("common");
  const submit = useSubmitReview(CALLER_SHOWS_ERRORS);
  const { canSign, isLoading: keypairLoading } = useReviewIdentity();
  const [reason, setReason] = useState("");

  function handleConfirm() {
    if (!canSign) return;
    submit.mutate(
      {
        subject: review.subject,
        action: "report_abuse",
        editTargetId: review.id,
        opinion: reason.trim() || undefined,
        stars: undefined,
      },
      {
        onSuccess: () => {
          setReason("");
          onClose();
        },
      },
    );
  }

  return (
    <Dialog open={open} onClose={onClose} busy={submit.isPending} fullWidth maxWidth="xs">
      <DialogTitle>{t("reportReview")}</DialogTitle>
      <DialogContent>
        <DialogContentText sx={{ mb: 2 }}>
          {review.opinion?.slice(0, 140) ?? review.stars?.toString()}
        </DialogContentText>
        <TextField
          label={t("reportReason")}
          disabled={submit.isPending}
          value={reason}
          onChange={(e) => setReason(e.target.value.slice(0, 280))}
          multiline
          rows={3}
          fullWidth
        />
        {submit.isError && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {t("reportReviewFailed")}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button disabled={submit.isPending} onClick={onClose}>
          {tc("cancel")}
        </Button>
        <Button
          startIcon={submit.isPending ? <CircularProgress color="inherit" size={16} /> : undefined}
          onClick={handleConfirm}
          disabled={submit.isPending || !canSign || keypairLoading}
          color="error"
          variant="contained"
        >
          {t("reportReview")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
