"use client";

import MyLocationIcon from "@mui/icons-material/MyLocation";
import Box from "@mui/material/Box";
import IconButton from "@mui/material/IconButton";
import Tooltip from "@mui/material/Tooltip";
import type { ChangeEvent, ComponentProps, KeyboardEvent, ReactNode } from "react";
import { BRAND } from "@/integration-api/runtime/theme";

export function WaypointInput({
  value,
  placeholder,
  onChange,
  onUseMyLocation,
  onFocus,
  onBlur,
  useMyLocationLabel = "Use my location",
  trailing,
  inputProps,
  onPress,
}: {
  value: string;
  placeholder: string;
  onChange: (v: string) => void;
  onUseMyLocation?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  useMyLocationLabel?: string;
  /** A control at the field's end, such as the stop-time button. */
  trailing?: ReactNode;
  /** What ties the field to its suggestions: keys and accessible state. */
  inputProps?: ComponentProps<"input">;
  /**
   * Makes the field a read-only button that opens a search instead (a phone's
   * trip card): no keyboard, and the press, not focus, starts the search.
   */
  onPress?: () => void;
}) {
  return (
    <Box
      sx={{
        display: "flex",
        alignItems: "center",
        gap: 0.5,
        px: 1.5,
        minHeight: 38,
        // Room for the wider touch areas of the buttons at the end.
        "@media (pointer: coarse)": { gap: 1.5 },
      }}
    >
      <Box
        component="input"
        {...inputProps}
        value={value}
        onChange={(e: ChangeEvent<HTMLInputElement>) => onChange(e.target.value)}
        onFocus={onPress ? undefined : onFocus}
        onBlur={onPress ? undefined : onBlur}
        readOnly={Boolean(onPress)}
        onClick={onPress}
        onKeyDown={
          onPress
            ? (event: KeyboardEvent<HTMLInputElement>) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onPress();
                }
              }
            : inputProps?.onKeyDown
        }
        placeholder={placeholder}
        sx={{
          flex: 1,
          border: "none",
          outline: "none",
          typography: "body2",
          color: "text.primary",
          bgcolor: "transparent",
          minWidth: 0,
          cursor: onPress ? "pointer" : undefined,
          "::placeholder": { color: "text.secondary" },
        }}
      />
      {onUseMyLocation && (
        <Tooltip title={useMyLocationLabel}>
          <IconButton
            size="small"
            onClick={onUseMyLocation}
            aria-label={useMyLocationLabel}
            sx={{ color: BRAND, flexShrink: 0 }}
          >
            <MyLocationIcon fontSize="inline" />
          </IconButton>
        </Tooltip>
      )}
      {trailing}
    </Box>
  );
}
