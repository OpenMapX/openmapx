"use client";

import TextField, { type TextFieldProps } from "@mui/material/TextField";
import { useState } from "react";

interface NumberFieldProps
  extends Omit<TextFieldProps, "value" | "defaultValue" | "type" | "onChange" | "onBlur"> {
  value: number | null | undefined;
  /** Which numbers can be used; without it, every number can. */
  accepts?: (value: number) => boolean;
  /** Called with each usable number, and with null when the field is emptied. */
  onChange: (value: number | null) => void;
}

/**
 * A number input that lets people type through values it cannot use, such as
 * "20" on the way to "2027" or "0" on the way to "0.35". Leaving the field
 * shows the last usable number again.
 */
export function NumberField({ value, accepts, onChange, ...props }: NumberFieldProps) {
  const [text, setText] = useState<string | null>(null);

  return (
    <TextField
      size="small"
      {...props}
      type="number"
      value={text ?? value ?? ""}
      onChange={(event) => {
        const raw = event.target.value.trim();
        setText(raw);
        if (raw === "") {
          onChange(null);
          return;
        }
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && (accepts?.(parsed) ?? true)) onChange(parsed);
      }}
      onBlur={() => setText(null)}
    />
  );
}
