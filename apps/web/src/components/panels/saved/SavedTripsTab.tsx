"use client";

import DeleteOutlinedIcon from "@mui/icons-material/DeleteOutlined";
import EditOutlinedIcon from "@mui/icons-material/EditOutlined";
import RouteIcon from "@mui/icons-material/Route";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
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
import { EmptyState } from "@/components/ui/EmptyState";
import { QueryState } from "@/components/ui/QueryState";
import { type TripAction, TripDialog } from "./TripDialog";

export function SavedTripsTab() {
  const t = useTranslations("saved");
  const tc = useTranslations("common");
  const trips = useSavedJourneys();
  const [action, setAction] = useState<Exclude<TripAction, { kind: "save" }> | null>(null);
  const { journeys = [], unavailable = [], totalCount } = trips.data ?? {};
  const current =
    action?.kind === "removeUnavailable"
      ? unavailable.some(({ id, state }) => id === action.id && state === action.state)
      : journeys.some(({ id }) => id === action?.id);
  return (
    <QueryState
      query={trips}
      isEmpty={(data) => data.totalCount === 0}
      empty={<EmptyState title={t("emptyTrips")} />}
    >
      {() => (
        <Box sx={{ p: 1 }}>
          <Typography variant="body2" color="textSecondary" sx={{ px: 1.5, py: 1 }}>
            {totalCount === undefined
              ? t("tripCountUnknown")
              : t("tripCount", { count: totalCount })}
          </Typography>
          {unavailable.length > 0 && (
            <Alert severity="warning" sx={{ mb: 1 }}>
              {t("tripRecovery")}
            </Alert>
          )}
          {unavailable.map(({ id, state }, index) => (
            <Box key={id} sx={{ display: "flex", alignItems: "center", gap: 1, pl: 1.5, py: 1 }}>
              <Typography variant="body2" sx={{ flex: 1, minWidth: 0 }}>
                {t(state === "unsupported" ? "tripUnsupported" : "tripUnreadable", {
                  number: index + 1,
                })}
              </Typography>
              <IconButton
                aria-label={t("removeUnavailable", { number: index + 1 })}
                onClick={() =>
                  setAction({ kind: "removeUnavailable", id, state, number: index + 1 })
                }
              >
                <DeleteOutlinedIcon fontSize="small" />
              </IconButton>
            </Box>
          ))}
          {journeys.map(({ id, name, intent }) => (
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
          {action && current && <TripDialog action={action} onClose={() => setAction(null)} />}
        </Box>
      )}
    </QueryState>
  );
}
