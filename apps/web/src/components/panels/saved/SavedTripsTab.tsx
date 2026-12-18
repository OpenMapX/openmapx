"use client";

import DeleteOutlinedIcon from "@mui/icons-material/DeleteOutlined";
import EditOutlinedIcon from "@mui/icons-material/EditOutlined";
import RouteIcon from "@mui/icons-material/Route";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import IconButton from "@mui/material/IconButton";
import Typography from "@mui/material/Typography";
import {
  decodeJourneyIntent,
  PANEL,
  useDirectionsStore,
  useSavedJourneys,
  useSidebarStore,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { TripDialog } from "./TripDialog";

export function SavedTripsTab() {
  const t = useTranslations("saved");
  const tc = useTranslations("common");
  const trips = useSavedJourneys();
  const [action, setAction] = useState<{
    kind: "rename" | "delete";
    id: string;
    name: string;
  } | null>(null);
  if (trips.isLoading) return <CircularProgress size={28} sx={{ m: 2 }} />;
  if (trips.isError)
    return (
      <Alert
        severity="error"
        action={<Button onClick={() => void trips.refetch()}>{tc("retry")}</Button>}
      >
        {tc("actionFailed")}
      </Alert>
    );
  if (!trips.data?.length)
    return (
      <Typography variant="body2" color="textSecondary" sx={{ p: 3, textAlign: "center" }}>
        {t("emptyTrips")}
      </Typography>
    );
  return (
    <Box sx={{ p: 1 }}>
      {trips.data.map(({ id, name, intent }) => (
        <Box key={id} sx={{ display: "flex", alignItems: "center" }}>
          <ClickableRow
            sx={{ gap: 1.5, p: 1.5 }}
            onClick={() => {
              useDirectionsStore.getState().openJourney(decodeJourneyIntent(intent));
              useSidebarStore.getState().openSidebar(PANEL.DIRECTIONS);
            }}
          >
            <RouteIcon color="primary" />
            <Box sx={{ minWidth: 0 }}>
              <Typography variant="subtitle2" noWrap>
                {name}
              </Typography>
              <Typography variant="body2" color="textSecondary" noWrap>
                {tc("stopsCount", { count: intent.waypoints.length })}
              </Typography>
            </Box>
          </ClickableRow>
          <IconButton
            aria-label={t("renameTrip")}
            onClick={() => setAction({ kind: "rename", id, name })}
          >
            <EditOutlinedIcon fontSize="small" />
          </IconButton>
          <IconButton
            aria-label={t("deleteTrip")}
            onClick={() => setAction({ kind: "delete", id, name })}
          >
            <DeleteOutlinedIcon fontSize="small" />
          </IconButton>
        </Box>
      ))}
      {action && <TripDialog action={action} onClose={() => setAction(null)} />}
    </Box>
  );
}
