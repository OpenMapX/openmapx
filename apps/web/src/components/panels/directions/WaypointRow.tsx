"use client";

import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import CloseIcon from "@mui/icons-material/Close";
import DragIndicatorIcon from "@mui/icons-material/DragIndicator";
import LocationOnIcon from "@mui/icons-material/LocationOn";
import ScheduleOutlinedIcon from "@mui/icons-material/ScheduleOutlined";
import Box from "@mui/material/Box";
import IconButton from "@mui/material/IconButton";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import type { Waypoint } from "@openmapx/core";
import type { ComponentProps } from "react";
import { WaypointInput } from "@/components/panels/directions/WaypointInput";
import { describeSchedule } from "@/components/panels/directions/WaypointScheduleDialog";
import { BRAND, RADIUS, transitionFor } from "@/integration-api/runtime/theme";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";

interface WaypointRowProps {
  waypoint: Waypoint;
  index: number;
  total: number;
  inputValue: string;
  onInputChange: (value: string) => void;
  onFocus: () => void;
  onBlur: () => void;
  onRemove: () => void;
  onUseMyLocation?: () => void;
  onEditSchedule?: () => void;
  moveLabel: string;
  removeLabel: string;
  useMyLocationLabel?: string;
  scheduleLabel?: string;
  scheduleEditLabel?: string;
  placeholder: string;
  inputProps?: ComponentProps<"input">;
  /** The field opens the stop search instead of taking typing. */
  onFieldPress?: () => void;
}

export function WaypointRow({
  waypoint,
  index,
  total,
  inputValue,
  onInputChange,
  onFocus,
  onBlur,
  onRemove,
  onUseMyLocation,
  onEditSchedule,
  moveLabel,
  removeLabel,
  useMyLocationLabel,
  scheduleLabel,
  scheduleEditLabel,
  placeholder,
  inputProps,
  onFieldPress,
}: WaypointRowProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: waypoint.id,
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
    zIndex: isDragging ? 10 : undefined,
  };

  const isOrigin = index === 0;
  const isDestination = index === total - 1;
  const canRemove = total > 2;
  const { time } = useDateTimeFormat();
  const scheduleSummary = describeSchedule(waypoint.schedule, (wallClock) =>
    time(wallClock + ":00Z", { timeZone: "UTC" }),
  );
  const waypointNumber = index; // intermediates are 1-based, but origin is 0

  const marker = isOrigin ? (
    <Box
      sx={{
        width: 12,
        height: 12,
        borderRadius: RADIUS.full,
        border: "2px solid",
        borderColor: "text.secondary",
      }}
    />
  ) : isDestination ? (
    <LocationOnIcon fontSize="small" sx={{ color: "error.main" }} />
  ) : (
    <Box
      sx={{
        width: 20,
        height: 20,
        borderRadius: RADIUS.small,
        bgcolor: BRAND,
        color: "primary.contrastText",
        typography: "caption",
        fontWeight: 700,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        lineHeight: 1,
      }}
    >
      {waypointNumber}
    </Box>
  );

  const scheduleButton = onEditSchedule && (
    <Tooltip title={scheduleSummary ? (scheduleEditLabel ?? "") : (scheduleLabel ?? "")}>
      <IconButton
        size="small"
        onClick={onEditSchedule}
        aria-label={
          scheduleSummary ? `${scheduleEditLabel ?? ""}: ${scheduleSummary}` : (scheduleLabel ?? "")
        }
        sx={{
          flexShrink: 0,
          color: scheduleSummary ? BRAND : "text.secondary",
          // Inside the field and out of the way on an unconstrained trip: it
          // appears on hover, and keyboard focus still reaches it.
          "@media (any-pointer: coarse)": { display: "inline-flex" },
          display: scheduleSummary ? "inline-flex" : "none",
          "*:hover > * > &, *:focus-within > * > &": { display: "inline-flex" },
        }}
      >
        {scheduleSummary ? (
          <Typography variant="caption" sx={{ fontWeight: 600, whiteSpace: "nowrap" }}>
            {scheduleSummary}
          </Typography>
        ) : (
          <ScheduleOutlinedIcon fontSize="small" />
        )}
      </IconButton>
    </Tooltip>
  );

  return (
    <Box
      ref={setNodeRef}
      style={style}
      sx={{
        display: "flex",
        alignItems: "center",
        gap: 0.5,
        "@media (hover: hover)": {
          "&:hover .waypoint-marker": { display: "none" },
          "&:hover .waypoint-grip": { display: "flex" },
        },
        "& .waypoint-handle:focus-visible .waypoint-marker": { display: "none" },
        "& .waypoint-handle:focus-visible .waypoint-grip": { display: "flex" },
      }}
    >
      {/* The marker doubles as the drag handle: hovering the row shows a grip
          in its place, and the whole column drags (or, focused, moves with the
          keyboard). */}
      <Box
        {...attributes}
        {...listeners}
        onKeyDown={(event) => {
          // Escape puts a held stop back; it must not close the panel as well.
          if (isDragging && event.key === "Escape") event.preventDefault();
          listeners?.onKeyDown?.(event);
        }}
        aria-label={moveLabel}
        // The library's own word for it is English only; the label says it.
        aria-roledescription={undefined}
        className="waypoint-handle"
        sx={{
          display: "flex",
          width: 24,
          height: 38,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
          cursor: "grab",
          touchAction: "none",
          borderRadius: RADIUS.field,
          position: "relative",
          // A dotted line joins this stop's marker to the next one.
          ...(!isDestination && {
            "&::after": {
              content: '""',
              position: "absolute",
              left: "calc(50% - 1px)",
              top: 27,
              bottom: -13,
              borderLeft: "2px dotted",
              borderColor: "text.disabled",
              pointerEvents: "none",
            },
          }),
          "&:focus-visible": { outline: "2px solid", outlineColor: "primary.main" },
        }}
      >
        <Box className="waypoint-marker" sx={{ display: "flex" }}>
          {marker}
        </Box>
        <Box className="waypoint-grip" sx={{ display: "none", color: "text.secondary" }}>
          <DragIndicatorIcon fontSize="small" />
        </Box>
      </Box>

      {/* Input */}
      <Box
        sx={[
          {
            flex: 1,
            minWidth: 0,
            border: "1px solid var(--omx-border)",
            borderRadius: RADIUS.field,
            bgcolor: "background.paper",
            "&:focus-within": {
              borderColor: BRAND,
              boxShadow: `inset 0 0 0 1px ${BRAND}`,
            },
            transition: transitionFor(["border-color", "box-shadow"]),
          },
        ]}
      >
        <WaypointInput
          value={inputValue}
          placeholder={placeholder}
          onChange={onInputChange}
          onUseMyLocation={isOrigin ? onUseMyLocation : undefined}
          onFocus={onFocus}
          onBlur={onBlur}
          useMyLocationLabel={useMyLocationLabel}
          inputProps={inputProps}
          onPress={onFieldPress}
          trailing={scheduleButton}
        />
      </Box>

      {canRemove && (
        <Tooltip title={removeLabel}>
          <IconButton
            size="small"
            onClick={onRemove}
            aria-label={removeLabel}
            sx={{ flexShrink: 0, color: "text.secondary" }}
          >
            <CloseIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      )}
    </Box>
  );
}
