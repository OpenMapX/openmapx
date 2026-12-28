"use client";

import Button from "@mui/material/Button";
import DialogActions from "@mui/material/DialogActions";
import DialogTitle from "@mui/material/DialogTitle";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemButton from "@mui/material/ListItemButton";
import ListItemText from "@mui/material/ListItemText";
import { formatRelativeTime, useParkedLocations, useVehicles } from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { useId } from "react";
import Dialog from "@/components/ui/Dialog";
import { useVehicleChoice } from "./vehicleChoice";

/** Asks which vehicle is parked when saving without an answer would delete another pin. */
export function ParkedVehicleChoice() {
  const answer = useVehicleChoice((state) => state.answer);
  return answer && <OpenChoice answer={answer} />;
}

function OpenChoice({
  answer,
}: {
  answer: NonNullable<ReturnType<typeof useVehicleChoice.getState>["answer"]>;
}) {
  const t = useTranslations("parking");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const titleId = useId();
  const { data: vehicles = [] } = useVehicles();
  const { data: parked = [] } = useParkedLocations();
  const options = [
    ...vehicles.map(({ id, name }) => ({ id, name })),
    { id: null, name: t("noVehicle") },
  ];
  return (
    <Dialog open onClose={() => answer(null)} aria-labelledby={titleId} maxWidth="xs" fullWidth>
      <DialogTitle id={titleId}>{t("chooseVehicle")}</DialogTitle>
      <List disablePadding>
        {options.map(({ id, name }) => {
          const replacing = parked.find((pin) => pin.vehicleId === id) ?? null;
          return (
            <ListItem key={id} disablePadding>
              <ListItemButton sx={{ px: 3 }} onClick={() => answer({ vehicleId: id, replacing })}>
                <ListItemText
                  primary={name}
                  secondary={
                    replacing &&
                    t("replacesSaved", {
                      when: formatRelativeTime(Date.parse(replacing.savedAt), { locale }),
                    })
                  }
                />
              </ListItemButton>
            </ListItem>
          );
        })}
      </List>
      <DialogActions>
        <Button onClick={() => answer(null)}>{tCommon("cancel")}</Button>
      </DialogActions>
    </Dialog>
  );
}
