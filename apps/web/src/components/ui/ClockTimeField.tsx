"use client";

import KeyboardOutlinedIcon from "@mui/icons-material/KeyboardOutlined";
import ScheduleOutlinedIcon from "@mui/icons-material/ScheduleOutlined";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import ButtonBase from "@mui/material/ButtonBase";
import IconButton from "@mui/material/IconButton";
import InputAdornment from "@mui/material/InputAdornment";
import InputBase from "@mui/material/InputBase";
import type { Theme } from "@mui/material/styles";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { type TimeFormat, useSettingsStore } from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { type KeyboardEvent, type PointerEvent, useId, useRef, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { RADIUS } from "@/integration-api/runtime/theme";

/** Whether times should show AM/PM: the user's time-format setting, else the locale's own convention. */
export function usesTwelveHourClock(locale: string, timeFormat: TimeFormat | undefined): boolean {
  if (timeFormat === "12h") return true;
  if (timeFormat === "24h") return false;
  return new Intl.DateTimeFormat(locale, { hour: "numeric" }).resolvedOptions().hour12 === true;
}

function formatTime(locale: string, ampm: boolean, hours: number, minutes: number): string {
  return new Intl.DateTimeFormat(locale, {
    hour: ampm ? "numeric" : "2-digit",
    minute: "2-digit",
    hour12: ampm,
    timeZone: "UTC",
  }).format(Date.UTC(2000, 0, 1, hours, minutes));
}

function dayPeriodLabel(locale: string, hours: number): string {
  const parts = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    hour12: true,
    timeZone: "UTC",
  }).formatToParts(Date.UTC(2000, 0, 1, hours));
  return parts.find((p) => p.type === "dayPeriod")?.value ?? (hours < 12 ? "AM" : "PM");
}

// These dimensions belong to the clock face and its fixed digit slots.
const PICKER_RADIUS = "28px";
const DISPLAY_DIGIT_SIZE = 57;
const INPUT_DIGIT_SIZE = 45;
const pad = (n: number) => String(n).padStart(2, "0");

/**
 * The starting point for an unset field: now, rounded up to five minutes. Just
 * before midnight that is the start of the next day.
 */
export function nextFiveMinutes(): Date {
  const next = new Date();
  next.setMinutes(Math.ceil(next.getMinutes() / 5) * 5, 0, 0);
  return next;
}

const tonal = (theme: Theme, color: "primary" | "secondary" | "text", amount: number) =>
  theme.alpha(
    color === "text"
      ? (theme.vars ?? theme).palette.text.primary
      : (theme.vars ?? theme).palette[color].main,
    amount,
  );

// Dial geometry in CSS pixels, after the Material 3 time picker.
const DIAL = 256;
const CENTER = DIAL / 2;
const HANDLE = 48;
const OUTER_RADIUS = 104;
const INNER_RADIUS = 68;

type View = "hours" | "minutes";

export interface ClockTimeFieldProps {
  label: string;
  /** Time of day on the dial, 0..23, or 24 for the end of the day; null when unset. */
  hours: number | null;
  /** 0..59; null when unset. */
  minutes: number | null;
  disabled?: boolean;
  error?: boolean;
  /**
   * For closing times: the top of the dial reads 24, and midnight is given
   * as 24:00, the end of the day.
   */
  endOfDay?: boolean;
  onChange: (hours: number, minutes: number) => void;
}

/**
 * A time-of-day field that opens the Material 3 time picker: a clock dial
 * with a text-input mode, as in Android's own time picker.
 */
export function ClockTimeField({
  label,
  hours,
  minutes,
  disabled = false,
  error = false,
  endOfDay = false,
  onChange,
}: ClockTimeFieldProps) {
  const t = useTranslations("timePicker");
  const locale = useLocale();
  const timeFormat = useSettingsStore((s) => s.timeFormat);
  const ampm = usesTwelveHourClock(locale, timeFormat);
  const [open, setOpen] = useState(false);
  const start = nextFiveMinutes();
  const formatted =
    hours === null || minutes === null
      ? ""
      : hours === 24 && !ampm
        ? `24:${pad(minutes)}`
        : formatTime(locale, ampm, hours, minutes);

  return (
    <>
      <TextField
        size="small"
        label={label}
        value={formatted}
        disabled={disabled}
        error={error}
        onClick={() => !disabled && setOpen(true)}
        onKeyDown={(e) => {
          if (!disabled && (e.key === "Enter" || e.key === " " || e.key === "ArrowDown")) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        sx={{ maxWidth: ampm ? 150 : 130, "& input": { cursor: disabled ? undefined : "pointer" } }}
        slotProps={{
          htmlInput: {
            readOnly: true,
            "aria-haspopup": "dialog",
            "aria-label": formatted ? t("open", { time: formatted }) : t("choose"),
          },
          input: {
            endAdornment: (
              <InputAdornment position="end" sx={{ pointerEvents: "none" }}>
                <ScheduleOutlinedIcon fontSize="small" />
              </InputAdornment>
            ),
          },
        }}
      />
      {open && (
        <TimePickerDialog
          {...(hours === null || minutes === null
            ? { hours: start.getHours(), minutes: start.getMinutes() }
            : { hours, minutes })}
          ampm={ampm}
          endOfDay={endOfDay}
          locale={locale}
          onCancel={() => setOpen(false)}
          onConfirm={(h, m) => {
            setOpen(false);
            if (h !== hours || m !== minutes) onChange(h, m);
          }}
        />
      )}
    </>
  );
}

interface TimePickerDialogProps {
  hours: number;
  minutes: number;
  ampm: boolean;
  endOfDay: boolean;
  locale: string;
  onCancel: () => void;
  onConfirm: (hours: number, minutes: number) => void;
}

function TimePickerDialog({
  hours,
  minutes,
  ampm,
  endOfDay,
  locale,
  onCancel,
  onConfirm,
}: TimePickerDialogProps) {
  const t = useTranslations("timePicker");
  const tCommon = useTranslations("common");
  const titleId = useId();
  const [draftHours, setDraftHours] = useState(hours);
  const [draftMinutes, setDraftMinutes] = useState(minutes);
  const [view, setView] = useState<View>("hours");
  const [mode, setMode] = useState<"dial" | "keyboard">("dial");
  const [hourText, setHourText] = useState("");
  const [minuteText, setMinuteText] = useState("");

  const displayHours = ampm ? draftHours % 12 || 12 : draftHours;
  const isPm = draftHours % 24 >= 12;

  // A closing time at exactly midnight is the end of the day, 24:00.
  const normalize = (h: number, m: number) => (endOfDay && h % 24 === 0 ? (m === 0 ? 24 : 0) : h);
  const setHours = (h: number) => setDraftHours(normalize(h, draftMinutes));
  const setMinutes = (m: number) => {
    setDraftMinutes(m);
    setDraftHours((h) => normalize(h, m));
  };

  const hourValid =
    /^\d{1,2}$/.test(hourText) &&
    (ampm
      ? Number(hourText) >= 1 && Number(hourText) <= 12
      : Number(hourText) <= (endOfDay ? 24 : 23));
  const minuteValid = /^\d{1,2}$/.test(minuteText) && Number(minuteText) <= 59;

  function parsedKeyboardTime(): { hours: number; minutes: number } | null {
    if (!hourValid || !minuteValid) return null;
    const h = Number(hourText);
    const m = Number(minuteText);
    return { hours: normalize(ampm ? (h % 12) + (isPm ? 12 : 0) : h, m), minutes: m };
  }

  function switchMode() {
    if (mode === "dial") {
      setHourText(ampm ? String(displayHours) : pad(draftHours));
      setMinuteText(pad(draftMinutes));
      setMode("keyboard");
      return;
    }
    const parsed = parsedKeyboardTime();
    if (parsed) {
      setDraftHours(parsed.hours);
      setDraftMinutes(parsed.minutes);
    }
    setMode("dial");
  }

  function setPeriod(pm: boolean) {
    if (pm !== isPm) setHours(((draftHours % 24) + 12) % 24);
  }

  const keyboardTime = mode === "keyboard" ? parsedKeyboardTime() : null;
  const canConfirm = mode === "dial" || keyboardTime !== null;

  function confirm() {
    if (mode === "keyboard") {
      if (keyboardTime) onConfirm(keyboardTime.hours, keyboardTime.minutes);
      return;
    }
    onConfirm(draftHours, draftMinutes);
  }

  return (
    <Dialog
      open
      onClose={onCancel}
      aria-labelledby={titleId}
      maxWidth={false}
      slotProps={{
        paper: {
          sx: {
            borderRadius: PICKER_RADIUS,
            p: 3,
            pb: 1.5,
            m: 2,
            width: 328,
            maxWidth: "calc(100vw - 32px)",
          },
        },
      }}
    >
      <Typography
        id={titleId}
        variant="caption"
        sx={{ color: "text.secondary", fontWeight: 500, letterSpacing: 0.5, mb: 2.5 }}
      >
        {mode === "dial" ? t("select") : t("enter")}
      </Typography>

      <Box sx={{ display: "flex", alignItems: "flex-start", justifyContent: "center", gap: 1.5 }}>
        <Box sx={{ display: "flex", alignItems: "flex-start" }}>
          {mode === "dial" ? (
            <>
              <TimeSegment
                value={pad(displayHours)}
                selected={view === "hours"}
                label={t("hours")}
                onClick={() => setView("hours")}
              />
              <Separator />
              <TimeSegment
                value={pad(draftMinutes)}
                selected={view === "minutes"}
                label={t("minutes")}
                onClick={() => setView("minutes")}
              />
            </>
          ) : (
            <>
              <TimeInput
                value={hourText}
                label={t("hour")}
                autoFocus
                invalid={hourText !== "" && !hourValid}
                onChange={setHourText}
                onEnter={confirm}
              />
              <Separator />
              <TimeInput
                value={minuteText}
                label={t("minute")}
                invalid={minuteText !== "" && !minuteValid}
                onChange={setMinuteText}
                onEnter={confirm}
              />
            </>
          )}
        </Box>
        {ampm && (
          <PeriodSelector
            amLabel={dayPeriodLabel(locale, 0)}
            pmLabel={dayPeriodLabel(locale, 12)}
            pm={isPm}
            height={mode === "dial" ? 80 : 72}
            onChange={setPeriod}
          />
        )}
      </Box>

      {mode === "dial" && (
        <Box sx={{ display: "flex", justifyContent: "center", mt: 4.5 }}>
          <TimeDial
            view={view}
            hours={draftHours}
            minutes={draftMinutes}
            ampm={ampm}
            endOfDay={endOfDay}
            label={view === "hours" ? t("hours") : t("minutes")}
            onHoursChange={setHours}
            onMinutesChange={setMinutes}
            onHoursSettled={() => setView("minutes")}
          />
        </Box>
      )}

      <Box sx={{ display: "flex", alignItems: "center", mt: 3 }}>
        <IconButton
          onClick={switchMode}
          data-picker-action="toggle-mode"
          aria-label={mode === "dial" ? t("toKeyboard") : t("toDial")}
          sx={{ ml: -1, color: "text.secondary" }}
        >
          {mode === "dial" ? <KeyboardOutlinedIcon /> : <ScheduleOutlinedIcon />}
        </IconButton>
        <Box sx={{ flex: 1 }} />
        <Button onClick={onCancel}>{tCommon("cancel")}</Button>
        <Button onClick={confirm} disabled={!canConfirm} data-picker-action="confirm">
          {t("ok")}
        </Button>
      </Box>
    </Dialog>
  );
}

function Separator() {
  return (
    <Box
      aria-hidden
      sx={{
        width: 24,
        height: 80,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: DISPLAY_DIGIT_SIZE,
        lineHeight: 1,
        color: "text.primary",
      }}
    >
      :
    </Box>
  );
}

const segmentSx = (selected: boolean) => (theme: Theme) => ({
  width: 96,
  borderRadius: RADIUS.field,
  fontSize: DISPLAY_DIGIT_SIZE,
  lineHeight: "64px",
  fontWeight: 400,
  fontVariantNumeric: "tabular-nums",
  color: selected
    ? (theme.vars ?? theme).palette.primary.main
    : (theme.vars ?? theme).palette.text.primary,
  bgcolor: selected ? tonal(theme, "primary", 0.16) : tonal(theme, "text", 0.07),
});

function TimeSegment({
  value,
  selected,
  label,
  onClick,
}: {
  value: string;
  selected: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <ButtonBase
      onClick={onClick}
      aria-label={`${label} ${value}`}
      aria-pressed={selected}
      sx={[segmentSx(selected), { height: 80, fontFamily: "inherit" }]}
    >
      {value}
    </ButtonBase>
  );
}

function TimeInput({
  value,
  label,
  autoFocus,
  invalid,
  onChange,
  onEnter,
}: {
  value: string;
  label: string;
  autoFocus?: boolean;
  invalid: boolean;
  onChange: (value: string) => void;
  onEnter: () => void;
}) {
  return (
    <Box>
      <InputBase
        value={value}
        autoFocus={autoFocus}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 2))}
        onFocus={(e) => e.target.select()}
        onKeyDown={(e) => e.key === "Enter" && onEnter()}
        inputProps={{ inputMode: "numeric", "aria-label": label, "aria-invalid": invalid }}
        sx={(theme) => ({
          ...segmentSx(false)(theme),
          height: 72,
          fontSize: INPUT_DIGIT_SIZE,
          lineHeight: "52px",
          border: "2px solid transparent",
          "&.Mui-focused": {
            color: (theme.vars ?? theme).palette.primary.main,
            borderColor: (theme.vars ?? theme).palette.primary.main,
            bgcolor: tonal(theme, "primary", 0.16),
          },
          ...(invalid && { borderColor: (theme.vars ?? theme).palette.error.main }),
          "& input": { textAlign: "center", p: 0, height: "100%" },
        })}
      />
      <Typography variant="caption" component="div" sx={{ color: "text.secondary", mt: 0.75 }}>
        {label}
      </Typography>
    </Box>
  );
}

function PeriodSelector({
  amLabel,
  pmLabel,
  pm,
  height,
  onChange,
}: {
  amLabel: string;
  pmLabel: string;
  pm: boolean;
  height: number;
  onChange: (pm: boolean) => void;
}) {
  const option = (selected: boolean, text: string, value: boolean) => (
    <ButtonBase
      onClick={() => onChange(value)}
      aria-pressed={selected}
      sx={(theme) => ({
        flex: 1,
        width: "100%",
        fontFamily: "inherit",
        typography: "body2",
        fontWeight: 500,
        color: selected
          ? (theme.vars ?? theme).palette.secondary.main
          : (theme.vars ?? theme).palette.text.secondary,
        bgcolor: selected ? tonal(theme, "secondary", 0.18) : "transparent",
      })}
    >
      {text}
    </ButtonBase>
  );
  return (
    <Box
      sx={{
        width: 52,
        height,
        display: "flex",
        flexDirection: "column",
        border: 1,
        borderColor: "divider",
        borderRadius: RADIUS.field,
        overflow: "hidden",
        "& > :first-of-type": { borderBottom: 1, borderColor: "divider" },
      }}
    >
      {option(!pm, amLabel, false)}
      {option(pm, pmLabel, true)}
    </Box>
  );
}

interface TimeDialProps {
  view: View;
  hours: number;
  minutes: number;
  ampm: boolean;
  endOfDay: boolean;
  label: string;
  onHoursChange: (hours: number) => void;
  onMinutesChange: (minutes: number) => void;
  onHoursSettled: () => void;
}

function polar(radius: number, step: number, steps: number) {
  const angle = (step / steps) * 2 * Math.PI;
  return { x: CENTER + radius * Math.sin(angle), y: CENTER - radius * Math.cos(angle) };
}

function TimeDial({
  view,
  hours,
  minutes,
  ampm,
  endOfDay,
  label,
  onHoursChange,
  onMinutesChange,
  onHoursSettled,
}: TimeDialProps) {
  const dialRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  // In 24-hour mode the outer ring holds 0–11 and the inner ring 12–23.
  const handleOnInnerRing = view === "hours" && !ampm && hours % 24 >= 12;
  const handleRadius = handleOnInnerRing ? INNER_RADIUS : OUTER_RADIUS;
  const handleStep = view === "hours" ? hours % 12 : minutes;
  const handleSteps = view === "hours" ? 12 : 60;
  const handle = polar(handleRadius, handleStep, handleSteps);
  const handleAngle = (handleStep / handleSteps) * 360;

  const labels =
    view === "hours"
      ? [
          ...Array.from({ length: 12 }, (_, i) => {
            const value = ampm ? i || 12 : i || (endOfDay ? 24 : 0);
            return { value, text: String(value), ...polar(OUTER_RADIUS, i, 12), inner: false };
          }),
          ...(ampm
            ? []
            : Array.from({ length: 12 }, (_, i) => ({
                value: i + 12,
                text: String(i + 12),
                ...polar(INNER_RADIUS, i, 12),
                inner: true,
              }))),
        ]
      : Array.from({ length: 12 }, (_, i) => ({
          value: i * 5,
          text: pad(i * 5),
          ...polar(OUTER_RADIUS, i, 12),
          inner: false,
        }));

  const selectedLabel = (value: number) =>
    view === "hours"
      ? ampm
        ? (hours % 12 || 12) === value
        : hours % 24 === value % 24
      : minutes === value;

  function pick(clientX: number, clientY: number) {
    const rect = dialRef.current?.getBoundingClientRect();
    if (!rect) return;
    const scale = DIAL / rect.width;
    const x = (clientX - rect.left) * scale - CENTER;
    const y = (clientY - rect.top) * scale - CENTER;
    const degrees = ((Math.atan2(x, -y) * 180) / Math.PI + 360) % 360;
    if (view === "minutes") {
      onMinutesChange(Math.round(degrees / 6) % 60);
      return;
    }
    const step = Math.round(degrees / 30) % 12;
    if (ampm) {
      onHoursChange(step + (hours >= 12 ? 12 : 0));
    } else {
      const inner = Math.hypot(x, y) < (OUTER_RADIUS + INNER_RADIUS) / 2;
      onHoursChange(step + (inner ? 12 : 0));
    }
  }

  function handlePointerDown(e: PointerEvent<HTMLDivElement>) {
    dragging.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    dialRef.current?.focus();
    pick(e.clientX, e.clientY);
  }

  function handlePointerUp() {
    if (!dragging.current) return;
    dragging.current = false;
    if (view === "hours") onHoursSettled();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const delta =
      e.key === "ArrowUp" || e.key === "ArrowRight"
        ? 1
        : e.key === "ArrowDown" || e.key === "ArrowLeft"
          ? -1
          : 0;
    if (delta === 0) return;
    e.preventDefault();
    if (view === "hours") onHoursChange((hours + delta + 24) % 24);
    else onMinutesChange((minutes + delta + 60) % 60);
  }

  return (
    <Box
      ref={dialRef}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={view === "hours" ? (endOfDay ? 24 : 23) : 59}
      aria-valuenow={view === "hours" ? hours : minutes}
      onPointerDown={handlePointerDown}
      onPointerMove={(e) => dragging.current && pick(e.clientX, e.clientY)}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => {
        dragging.current = false;
      }}
      onKeyDown={handleKeyDown}
      sx={(theme) => ({
        position: "relative",
        width: DIAL,
        height: DIAL,
        flexShrink: 0,
        borderRadius: RADIUS.full,
        bgcolor: tonal(theme, "text", 0.07),
        touchAction: "none",
        userSelect: "none",
        cursor: "pointer",
        outline: "none",
        "&:focus-visible": {
          boxShadow: `0 0 0 2px ${(theme.vars ?? theme).palette.primary.main}`,
        },
      })}
    >
      <Box
        aria-hidden
        sx={{
          position: "absolute",
          left: CENTER - 1,
          top: CENTER - handleRadius,
          width: 2,
          height: handleRadius,
          bgcolor: "primary.main",
          transformOrigin: "bottom center",
          transform: `rotate(${handleAngle}deg)`,
        }}
      />
      <Box
        aria-hidden
        sx={{
          position: "absolute",
          left: CENTER - 4,
          top: CENTER - 4,
          width: 8,
          height: 8,
          borderRadius: RADIUS.full,
          bgcolor: "primary.main",
        }}
      />
      <Box
        aria-hidden
        sx={{
          position: "absolute",
          left: handle.x - HANDLE / 2,
          top: handle.y - HANDLE / 2,
          width: HANDLE,
          height: HANDLE,
          borderRadius: RADIUS.full,
          bgcolor: "primary.main",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {view === "minutes" && minutes % 5 !== 0 && (
          <Box
            sx={{ width: 4, height: 4, borderRadius: RADIUS.full, bgcolor: "primary.contrastText" }}
          />
        )}
      </Box>
      {labels.map((l) => (
        <Box
          key={`${l.inner ? "i" : "o"}${l.value}`}
          aria-hidden
          sx={{
            position: "absolute",
            left: l.x - HANDLE / 2,
            top: l.y - HANDLE / 2,
            width: HANDLE,
            height: HANDLE,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            typography: l.inner ? "body2" : "body1",
            fontVariantNumeric: "tabular-nums",
            pointerEvents: "none",
            color: selectedLabel(l.value)
              ? "primary.contrastText"
              : l.inner
                ? "text.secondary"
                : "text.primary",
          }}
        >
          {l.text}
        </Box>
      ))}
    </Box>
  );
}
