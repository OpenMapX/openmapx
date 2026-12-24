"use client";

import { CALLER_SHOWS_ERRORS, type SavedList, useDeleteList } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";

import { useSavedListName } from "./useSavedListName";

export function DeleteListDialog({
  list,
  onClose,
  onDeleted,
}: {
  list: SavedList;
  onClose: () => void;
  onDeleted?: () => void;
}) {
  const t = useTranslations("saved");
  const resolveListName = useSavedListName();
  const remove = useDeleteList(CALLER_SHOWS_ERRORS);

  return (
    <ConfirmDialog
      open
      title={t("deleteListTitle", { name: resolveListName(list.name) })}
      message={t("deleteListConfirm")}
      confirmLabel={t("delete")}
      confirmColor="error"
      loading={remove.isPending}
      error={remove.isError ? t("deleteListFailed") : null}
      onCancel={onClose}
      onConfirm={() =>
        remove.mutate(list.id, {
          onSuccess: () => {
            onClose();
            onDeleted?.();
          },
        })
      }
    />
  );
}
