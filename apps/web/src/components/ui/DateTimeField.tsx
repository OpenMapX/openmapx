"use client";

import CloseIcon from "@mui/icons-material/Close";
import Box from "@mui/material/Box";
import IconButton from "@mui/material/IconButton";
import TextField from "@mui/material/TextField";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ClockTimeField, nextFiveMinutes } from "./ClockTimeField";
import { useDateInput } from "./useDateInput";

const pad = (n: number) => String(n).padStart(2, "0");

function localDate(at: Date): string {
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** The time a date picked before any time starts from. */
function startingTime(date: string): { hours: number; minutes: number } {
  const next = nextFiveMinutes();
  // Just before midnight the next five minutes are tomorrow's; today still has its last one.
  if (date === localDate(new Date()) && date !== localDate(next)) return { hours: 23, minutes: 59 };
  return { hours: next.getHours(), minutes: next.getMinutes() };
}

/** The date a time picked before any date falls on: today, or tomorrow once it has passed. */
function nextDateAt(hours: number, minutes: number): string {
  const day = new Date();
  if (hours * 60 + minutes < day.getHours() * 60 + day.getMinutes()) day.setDate(day.getDate() + 1);
  return localDate(day);
}

/** Splits a local `YYYY-MM-DDTHH:mm` value into its date and its time of day. */
function splitValue(value: string): {
  date: string;
  hours: number | null;
  minutes: number | null;
} {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!match) return { date: "", hours: null, minutes: null };
  return { date: match[1] ?? "", hours: Number(match[2]), minutes: Number(match[3]) };
}

export interface DateTimeFieldProps {
  /** Local wall-clock `YYYY-MM-DDTHH:mm`, or "" when unset. */
  value: string;
  /** Receives a local `YYYY-MM-DDTHH:mm`, or "" when cleared. */
  onChange: (value: string) => void;
  /** Names the date and time pair for assistive technology. */
  label: string;
  /** Visible label of the date field; "Date" by default. */
  dateLabel?: string;
  /** Shows a button that clears the value. */
  clearable?: boolean;
  /** Earliest and latest selectable dates, local `YYYY-MM-DD`. */
  minDate?: string;
  maxDate?: string;
  error?: boolean;
  disabled?: boolean;
  "aria-describedby"?: string;
  "data-testid"?: string;
}

/**
 * A date and a time of day, entered as the browser's date field next to the
 * clock-dial time field. It takes and gives the local wall-clock string a
 * `datetime-local` input would, so it can replace one directly.
 */
export function DateTimeField({
  value,
  onChange,
  label,
  dateLabel,
  clearable = false,
  minDate,
  maxDate,
  error = false,
  disabled = false,
  "aria-describedby": describedBy,
  "data-testid": testId,
}: DateTimeFieldProps) {
  const t = useTranslations("timePicker");
  const tCommon = useTranslations("common");
  // The last value given out, so a time picked right after a date builds on that
  // date even while the owner's value (a server record, say) has not caught up.
  const [prevValue, setPrevValue] = useState(value);
  const [current, setCurrent] = useState(value);
  if (prevValue !== value) {
    setPrevValue(value);
    setCurrent(value);
  }
  const { date, hours, minutes } = splitValue(current);

  function change(next: string) {
    setCurrent(next);
    onChange(next);
  }

  function emit(nextDate: string, nextHours: number, nextMinutes: number) {
    change(`${nextDate}T${pad(nextHours)}:${pad(nextMinutes)}`);
  }

  const dateInput = useDateInput({
    value: date,
    min: minDate,
    max: maxDate,
    onAccept: (nextDate) => {
      const time = hours === null || minutes === null ? startingTime(nextDate) : { hours, minutes };
      emit(nextDate, time.hours, time.minutes);
    },
    onClear: clearable ? () => change("") : undefined,
  });

  return (
    <Box
      role="group"
      aria-label={label}
      aria-describedby={describedBy}
      data-testid={testId}
      sx={{ display: "flex", alignItems: "center", gap: 1, width: "100%" }}
    >
      <TextField
        size="small"
        type="date"
        label={dateLabel ?? t("date")}
        value={dateInput.value}
        disabled={disabled}
        error={error}
        onChange={dateInput.onChange}
        onBlur={dateInput.onBlur}
        slotProps={{
          inputLabel: { shrink: true },
          htmlInput: { min: dateInput.min, max: dateInput.max },
        }}
        sx={{ flex: 1, minWidth: 0 }}
      />
      <Box sx={{ flexShrink: 0 }}>
        <ClockTimeField
          label={t("time")}
          hours={hours}
          minutes={minutes}
          disabled={disabled}
          error={error}
          onChange={(nextHours, nextMinutes) =>
            emit(date || nextDateAt(nextHours, nextMinutes), nextHours, nextMinutes)
          }
        />
      </Box>
      {clearable && current && (
        <IconButton
          size="small"
          aria-label={tCommon("clear")}
          disabled={disabled}
          onClick={() => change("")}
        >
          <CloseIcon fontSize="small" />
        </IconButton>
      )}
    </Box>
  );
}
