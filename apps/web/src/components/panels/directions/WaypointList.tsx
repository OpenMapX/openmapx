"use client";

import type { Active, Announcements, DragEndEvent, Over } from "@dnd-kit/core";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import AddCircleOutlineIcon from "@mui/icons-material/AddCircleOutlined";
import SwapVertIcon from "@mui/icons-material/SwapVert";
import Box from "@mui/material/Box";
import IconButton from "@mui/material/IconButton";
import Typography from "@mui/material/Typography";
import { MAX_DIRECTIONS_WAYPOINTS, type Waypoint } from "@openmapx/core";
import type { useTranslations } from "next-intl";
import type { ComponentProps } from "react";
import { WaypointRow } from "@/components/panels/directions/WaypointRow";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { BRAND } from "@/integration-api/runtime/theme";

/** A stop field's placeholder: origin, destination or a numbered stop between. */
export function waypointPlaceholder(
  t: ReturnType<typeof useTranslations>,
  index: number,
  total: number,
): string {
  if (index === 0) return t("chooseOrigin");
  if (index === total - 1) return t("chooseDestination");
  return `${t("addStop")} ${index}`;
}

interface WaypointListProps {
  waypoints: Waypoint[];
  inputValues: string[];
  onInputChange: (index: number, value: string) => void;
  onFocus: (index: number) => void;
  onBlur: () => void;
  onReorder: (fromIndex: number, toIndex: number) => void;
  onAdd: (afterIndex: number) => void;
  onRemove: (index: number) => void;
  onReverse: () => void;
  onUseMyLocation?: () => void;
  /** Opens the per-stop time editor. Omitted where schedules do not apply (EV). */
  onEditSchedule?: (index: number) => void;
  /** EV mode only supports origin + destination (see ev-plan.ts re-route assumption) — hides the add-stop affordance. */
  isEvMode?: boolean;
  /** What ties each field to its suggestions. */
  inputProps?: (index: number) => ComponentProps<"input">;
  /**
   * On a phone the fields don't take typing: pressing one opens the main
   * search to choose that stop.
   */
  onFieldPress?: (index: number) => void;
  t: ReturnType<typeof useTranslations>;
}

export function WaypointList({
  waypoints,
  inputValues,
  onInputChange,
  onFocus,
  onBlur,
  onReorder,
  onAdd,
  onRemove,
  onReverse,
  onUseMyLocation,
  onEditSchedule,
  isEvMode = false,
  inputProps,
  onFieldPress,
  t,
}: WaypointListProps) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = waypoints.findIndex((w) => w.id === active.id);
    const newIndex = waypoints.findIndex((w) => w.id === over.id);
    if (oldIndex !== -1 && newIndex !== -1) {
      onReorder(oldIndex, newIndex);
    }
  };

  const stopName = (index: number) => {
    if (inputValues[index]) return inputValues[index];
    if (index === 0) return t("origin");
    return index === waypoints.length - 1 ? t("destination") : t("stopNumber", { number: index });
  };
  /** The dragged stop and the place it would take, or already has. */
  const announcePosition = (active: Active, over: Over | null = null) => {
    const from = waypoints.findIndex((w) => w.id === active.id);
    const to = over ? waypoints.findIndex((w) => w.id === over.id) : from;
    return t("stopPosition", {
      stop: stopName(from),
      position: to + 1,
      total: waypoints.length,
    });
  };
  const announcements: Announcements = {
    onDragStart: ({ active }) => announcePosition(active),
    onDragOver: ({ active, over }) => announcePosition(active, over),
    onDragEnd: ({ active, over }) => announcePosition(active, over),
    onDragCancel: ({ active }) => announcePosition(active),
  };

  const canAddMore = waypoints.length < MAX_DIRECTIONS_WAYPOINTS && !isEvMode;

  return (
    <Box sx={{ px: 1.5, pt: 0.75, pb: 0.5 }}>
      <Box sx={{ display: "flex", alignItems: "stretch", gap: 0.5 }}>
        {/* Waypoint rows with drag and drop */}
        <Box sx={{ flex: 1, display: "flex", flexDirection: "column", gap: 0.5, minWidth: 0 }}>
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
            accessibility={{
              announcements,
              screenReaderInstructions: { draggable: t("moveStopInstructions") },
            }}
            modifiers={[restrictToVerticalAxis]}
          >
            <SortableContext
              items={waypoints.map((w) => w.id)}
              strategy={verticalListSortingStrategy}
            >
              {waypoints.map((wp, i) => (
                <WaypointRow
                  key={wp.id}
                  waypoint={wp}
                  index={i}
                  total={waypoints.length}
                  inputProps={inputProps?.(i)}
                  onFieldPress={onFieldPress ? () => onFieldPress(i) : undefined}
                  inputValue={inputValues[i] ?? ""}
                  onInputChange={(v) => onInputChange(i, v)}
                  onFocus={() => onFocus(i)}
                  onBlur={onBlur}
                  onRemove={() => onRemove(i)}
                  onUseMyLocation={onUseMyLocation}
                  onEditSchedule={onEditSchedule ? () => onEditSchedule(i) : undefined}
                  moveLabel={t("moveStop", { stop: stopName(i) })}
                  removeLabel={t("removeStop")}
                  useMyLocationLabel={t("useMyLocation")}
                  scheduleLabel={t("scheduleStop")}
                  scheduleEditLabel={t("scheduleEdit")}
                  placeholder={waypointPlaceholder(t, i, waypoints.length)}
                />
              ))}
            </SortableContext>
          </DndContext>
        </Box>

        {/* Swap / reverse button */}
        <Box sx={{ display: "flex", alignItems: "center", flexShrink: 0 }}>
          <IconButton size="small" onClick={onReverse} aria-label={t("swap")}>
            <SwapVertIcon />
          </IconButton>
        </Box>
      </Box>
      {/* Add stop button */}
      {canAddMore && (
        <ClickableRow
          onClick={() => onAdd(waypoints.length - 2)}
          sx={{
            gap: 0.5,
            mt: 0.5,
            py: 0.75,
            color: "text.secondary",
            "&:hover": { color: BRAND },
          }}
        >
          {/* Lined up with the waypoint markers and the text inside the fields. */}
          <Box sx={{ width: 24, display: "flex", justifyContent: "center", flexShrink: 0 }}>
            <AddCircleOutlineIcon fontSize="small" />
          </Box>
          <Typography variant="body2" sx={{ pl: 1.5 }}>
            {t("addStop")}
          </Typography>
        </ClickableRow>
      )}
    </Box>
  );
}
