"use client";

import DeleteOutlinedIcon from "@mui/icons-material/DeleteOutlined";
import Alert from "@mui/material/Alert";
import DialogContent from "@mui/material/DialogContent";
import IconButton from "@mui/material/IconButton";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemText from "@mui/material/ListItemText";
import { formatMeasurementDistance, useNavigationStore } from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { DialogHeader } from "@/components/ui/DialogHeader";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { tripWithoutStop, useTripStops } from "@/lib/navigation/trip/useTripStops";
import { type TripStopsChange, useTripStopsChange } from "@/lib/navigation/trip/useTripStopsChange";

/** The stops ahead on the trip under way, each of which the driver can leave out. */
export function TripStopsDialog({
  open,
  onClose,
  units,
}: {
  open: boolean;
  onClose: () => void;
  units: "metric" | "imperial";
}) {
  const t = useTranslations("navigation");
  // Held here, so that closing the dialog does not call off a change on its way.
  const { changeStops } = useTripStopsChange();
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="xs">
      <DialogHeader title={t("menu.stops")} onClose={onClose} />
      <DialogContent sx={{ px: 0, pt: 0 }}>
        <StopsAhead units={units} changeStops={changeStops} />
      </DialogContent>
    </Dialog>
  );
}

function StopsAhead({
  units,
  changeStops,
}: {
  units: "metric" | "imperial";
  changeStops: (change: TripStopsChange) => Promise<boolean>;
}) {
  const t = useTranslations("navigation");
  const td = useTranslations("directions");
  const locale = useLocale();
  const { time } = useDateTimeFormat();
  const stops = useTripStops();
  const guiding = useNavigationStore((s) => s.status === "navigating");
  const [removing, setRemoving] = useState(false);
  const [failed, setFailed] = useState(false);

  const remove = async (index: number) => {
    setFailed(false);
    setRemoving(true);
    const change = tripWithoutStop(stops, index);
    const removed = change !== null && (await changeStops(change));
    setRemoving(false);
    setFailed(!removed);
  };

  return (
    <>
      {failed && (
        <Alert severity="error" sx={{ mx: 2, mb: 1 }}>
          {t("stopRemoveFailed")}
        </Alert>
      )}
      <List disablePadding>
        {stops.map((stop, i) => {
          const last = i === stops.length - 1;
          const name =
            stop.label || (last ? td("destination") : td("stopNumber", { number: stop.index }));
          return (
            <ListItem
              key={stop.index}
              sx={{ minHeight: 56, pl: 3 }}
              secondaryAction={
                !last && (
                  <IconButton
                    onClick={() => void remove(stop.index)}
                    disabled={removing || !guiding}
                    aria-label={t("removeStop", { stop: name })}
                  >
                    <DeleteOutlinedIcon />
                  </IconButton>
                )
              }
            >
              <ListItemText
                primary={name}
                secondary={t("stopAhead", {
                  distance: formatMeasurementDistance(stop.distanceMeters, units, locale),
                  time: time(stop.arrivalMs),
                })}
              />
            </ListItem>
          );
        })}
      </List>
    </>
  );
}
