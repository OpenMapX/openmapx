"use client";

import { CALLER_SHOWS_ERRORS, useRevokeListGrant } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { ConfirmDialog, type ConfirmDialogProps } from "@/components/ui/ConfirmDialog";

/** Asks before an account loses its access to a list, whichever side ends it. */
export function RemoveAccessDialog({
  grantId,
  onClose,
  ...question
}: Pick<ConfirmDialogProps, "title" | "message" | "confirmLabel"> & {
  grantId: string;
  onClose: () => void;
}) {
  const t = useTranslations("common");
  const remove = useRevokeListGrant(CALLER_SHOWS_ERRORS);
  return (
    <ConfirmDialog
      {...question}
      open
      confirmColor="error"
      loading={remove.isPending}
      error={remove.isError ? t("actionFailed") : null}
      onCancel={onClose}
      onConfirm={() => remove.mutate(grantId, { onSuccess: onClose })}
    />
  );
}
