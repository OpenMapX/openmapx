"use client";

import Visibility from "@mui/icons-material/Visibility";
import VisibilityOff from "@mui/icons-material/VisibilityOff";
import IconButton from "@mui/material/IconButton";
import InputAdornment from "@mui/material/InputAdornment";
import TextField from "@mui/material/TextField";
import { useState } from "react";

export function PasswordField({
  label,
  toggleLabel,
  value,
  onChange,
  autoComplete,
  required = false,
  autoFocus = false,
  mb = 1.5,
}: {
  label: string;
  toggleLabel: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: string;
  required?: boolean;
  autoFocus?: boolean;
  mb?: number;
}) {
  const [shown, setShown] = useState(false);
  return (
    <TextField
      fullWidth
      label={label}
      type={shown ? "text" : "password"}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      required={required}
      autoFocus={autoFocus}
      sx={{ mb }}
      autoComplete={autoComplete}
      slotProps={{
        input: {
          endAdornment: (
            <InputAdornment position="end">
              <IconButton
                aria-label={toggleLabel}
                aria-pressed={shown}
                onClick={() => setShown(!shown)}
                edge="end"
                size="small"
              >
                {shown ? <VisibilityOff /> : <Visibility />}
              </IconButton>
            </InputAdornment>
          ),
        },
      }}
    />
  );
}
