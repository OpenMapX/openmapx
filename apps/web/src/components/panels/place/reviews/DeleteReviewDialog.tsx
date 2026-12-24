"use client";

import DialogContentText from "@mui/material/DialogContentText";
import type { Review } from "@openmapx/core";
import { CALLER_SHOWS_ERRORS } from "@openmapx/core";
import { useSubmitReview } from "@openmapx/mangrove-react";
import { useTranslations } from "next-intl";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";

interface Props {
  open: boolean;
  onClose: () => void;
  /** The review to delete. Must belong to the signed-in user. */
  review: Review;
  /** Subject of the place the review belongs to — passed through so cache
   *  invalidation on success targets the right reviews list. */
  subject: { lat: number; lng: number; name: string; osmId?: string };
}

export function DeleteReviewDialog({ open, onClose, review, subject }: Props) {
  const t = useTranslations("place");

  const submit = useSubmitReview(CALLER_SHOWS_ERRORS);

  return (
    <ConfirmDialog
      open={open}
      title={t("deleteReview")}
      confirmLabel={t("deleteReview")}
      confirmColor="error"
      loading={submit.isPending}
      error={submit.isError ? t("deleteReviewFailed") : null}
      onCancel={onClose}
      onConfirm={() =>
        submit.mutate(
          { subject, action: "delete", editTargetId: review.id },
          { onSuccess: onClose },
        )
      }
      message={
        <>
          {t("deleteReviewConfirm")}
          {review.opinion && (
            <DialogContentText
              variant="body2"
              sx={{
                fontStyle: "italic",
                borderLeft: 3,
                borderColor: "divider",
                pl: 1.5,
                py: 0.5,
                mt: 1,
              }}
            >
              {review.opinion.slice(0, 160)}
              {review.opinion.length > 160 ? "…" : ""}
            </DialogContentText>
          )}
        </>
      }
    />
  );
}
