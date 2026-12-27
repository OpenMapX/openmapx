"use client";

import { CALLER_SHOWS_ERRORS, type SavedPlace, useRemovePlace } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { savedPlaceName } from "@/lib/openSavedPlace";

export function RemovePlaceDialog({
  place,
  listName,
  onClose,
}: {
  place: SavedPlace;
  listName: string;
  onClose: () => void;
}) {
  const t = useTranslations("saved");
  const tCommon = useTranslations("common");
  const remove = useRemovePlace(CALLER_SHOWS_ERRORS);

  return (
    <ConfirmDialog
      open
      title={t("removePlaceTitle", { name: savedPlaceName(place), list: listName })}
      message={t(place.note ? "removePlaceNoteConfirm" : "removePlaceConfirm")}
      confirmLabel={t("removePlaceAction")}
      confirmColor="error"
      loading={remove.isPending}
      error={remove.isError ? tCommon("actionFailed") : null}
      onCancel={onClose}
      onConfirm={() => remove.mutate(place.id, { onSuccess: onClose })}
    />
  );
}
