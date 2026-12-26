"use client";

import Box from "@mui/material/Box";
import Divider from "@mui/material/Divider";
import Typography from "@mui/material/Typography";
import { type ReceivedPlace, useReceivedListPlaces, useReceivedLists } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useCallback } from "react";
import { AttributionDetailsGroup } from "@/components/ui/AttributionDetailsGroup";
import { EmptyState } from "@/components/ui/EmptyState";
import { QueryState } from "@/components/ui/QueryState";
import { useMap } from "@/integration-api/map/MapContext";
import { resolveListIcon } from "@/lib/listIcon";
import { openSavedPlace } from "@/lib/openSavedPlace";
import { iconTileSx } from "./SavedListDetail";
import { SavedListRows } from "./SavedListRows";
import { useSavedListName } from "./useSavedListName";

/** A list another account shares with the reader. They can open its places, not change them. */
export function ReceivedListDetail({ listId }: { listId: string }) {
  const t = useTranslations("saved");
  const resolveListName = useSavedListName();
  const { flyTo } = useMap();
  const listsQuery = useReceivedLists();
  const placesQuery = useReceivedListPlaces(listId);
  const handleSelect = useCallback((place: ReceivedPlace) => openSavedPlace(place, flyTo), [flyTo]);

  const list = listsQuery.data?.find((received) => received.id === listId);
  if (!list || placesQuery.data === null)
    return (
      <QueryState query={listsQuery}>
        {() => <EmptyState title={t("listUnavailable")} />}
      </QueryState>
    );

  return (
    <Box>
      <Box sx={{ display: "flex", alignItems: "center", gap: 1.5, px: 2, pb: 2 }}>
        <Box sx={iconTileSx}>{resolveListIcon(list.icon, 28)}</Box>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="h6" sx={{ overflowWrap: "anywhere" }}>
            {resolveListName(list.name)}
          </Typography>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {t("sharedBy", { count: list.placeCount, name: list.ownerName })}
          </Typography>
        </Box>
      </Box>
      <Divider />
      <QueryState
        query={placesQuery}
        isEmpty={(places) => !places?.length}
        empty={<EmptyState title={t("places", { count: 0 })} />}
      >
        {(places) =>
          places && (
            <AttributionDetailsGroup placement="footer">
              <SavedListRows places={places} onSelect={handleSelect} />
            </AttributionDetailsGroup>
          )
        }
      </QueryState>
    </Box>
  );
}
