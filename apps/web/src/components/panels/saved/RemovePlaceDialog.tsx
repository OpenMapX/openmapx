"use client";

import { CALLER_SHOWS_ERRORS, type SavedPlace, useRemovePlace } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { savedPlaceName } from "@/lib/openSavedPlace";
import { savedWriteError } from "@/lib/savedWriteError";

/**
 * Asks before a saved place is removed. When it was moved or got another note meanwhile, the
 * answer no longer fits it: the place stays and the question closes.
 */
export function RemovePlaceDialog({
  place,
  listName,
  onClose,
  onChanged,
}: {
  place: SavedPlace;
  listName: string;
  onClose: () => void;
  onChanged: () => void;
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
      onConfirm={() =>
        remove.mutate(place, {
          onSuccess: onClose,
          onError: (error) => {
            if (savedWriteError(error).key !== "placeChanged") return;
            onClose();
            onChanged();
          },
        })
      }
    />
  );
}
