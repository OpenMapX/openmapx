"use client";

import Box from "@mui/material/Box";
import MenuItem from "@mui/material/MenuItem";
import Switch from "@mui/material/Switch";
import TextField from "@mui/material/TextField";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Typography from "@mui/material/Typography";
import type {
  LegendChoiceProps,
  LegendFiltersProps,
  LegendKeyItem,
  LegendKeyProps,
  LegendScaleProps,
  LegendSectionProps,
  LegendStatusProps,
  LegendSwitchProps,
} from "@openmapx/web-sdk";
import { useTranslations } from "next-intl";
import { type ReactNode, useId } from "react";
import { ColorDot, FilterChip } from "@/integration-api/components/FilterChip";
import { RADIUS } from "@/integration-api/runtime/theme";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";

/**
 * The parts inside an `OverlayLegend`. A legend is a stack of them, so every
 * layer asks for the same thing with the same control: a switch shows or hides
 * a part of the layer, a choice picks one value, filters pick any number, a
 * scale or a key explains the colours, and a status says why the map is empty.
 */

function LegendLabel({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <Typography id={id} variant="caption" component="div" sx={{ color: "text.secondary", mb: 0.5 }}>
      {children}
    </Typography>
  );
}

/** A named group of controls or keys. */
export function LegendSection({ label, children }: LegendSectionProps) {
  const labelId = useId();
  return (
    <Box role="group" aria-labelledby={labelId} sx={{ mt: 1.25 }}>
      <LegendLabel id={labelId}>{label}</LegendLabel>
      {children}
    </Box>
  );
}

/** A part of the layer that can be shown or hidden. The whole row is the switch's label. */
export function LegendSwitch({
  label,
  description,
  ariaLabel,
  icon,
  checked,
  onChange,
  disabled,
  children,
}: LegendSwitchProps) {
  const labelId = useId();
  const descriptionId = useId();
  return (
    <Box sx={{ mt: 0.75 }}>
      <Box
        component="label"
        sx={{
          display: "flex",
          alignItems: "center",
          gap: 1,
          minHeight: 32,
          cursor: disabled ? "default" : "pointer",
          "@media (pointer: coarse)": { minHeight: 44 },
        }}
      >
        {icon && (
          <Box
            component="span"
            aria-hidden
            sx={{
              display: "flex",
              flexShrink: 0,
              color: checked ? "primary.main" : "text.secondary",
            }}
          >
            {icon}
          </Box>
        )}
        <Box component="span" sx={{ flex: 1, minWidth: 0 }}>
          <Typography
            id={labelId}
            component="span"
            variant="body2"
            sx={{ display: "block", color: disabled ? "text.disabled" : "text.primary" }}
          >
            {label}
          </Typography>
          {description && (
            <Typography
              id={descriptionId}
              component="span"
              variant="caption"
              sx={{ display: "block", color: "text.secondary" }}
            >
              {description}
            </Typography>
          )}
        </Box>
        <Switch
          size="small"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
          slotProps={{
            input: {
              "aria-label": ariaLabel,
              "aria-labelledby": ariaLabel ? undefined : labelId,
              "aria-describedby": description ? descriptionId : undefined,
            },
          }}
        />
      </Box>
      {checked && children}
    </Box>
  );
}

/** Buttons stay on one or two rows up to this many options; more go into a menu. */
const MOST_BUTTONS = 4;

/** One of several values. */
export function LegendChoice<T extends string | number>({
  label,
  value,
  options,
  menu,
  onReselect,
  onChange,
  disabled,
}: LegendChoiceProps<T>) {
  const labelId = useId();
  if (menu || options.length > MOST_BUTTONS) {
    return (
      <TextField
        select
        id={labelId}
        fullWidth
        label={label}
        value={value}
        disabled={disabled}
        onChange={(event) => {
          const next = options.find((option) => String(option.value) === event.target.value);
          if (next) onChange(next.value);
        }}
        sx={{ mt: 1.5 }}
      >
        {options.map((option) => (
          <MenuItem
            disabled={option.disabled}
            key={option.value}
            value={String(option.value)}
            sx={{ whiteSpace: "normal", overflowWrap: "anywhere", gap: 0.75 }}
          >
            {option.color ? <ColorDot color={option.color} /> : option.icon}
            {option.label}
          </MenuItem>
        ))}
      </TextField>
    );
  }
  return (
    <Box sx={{ mt: 1.25 }}>
      <LegendLabel id={labelId}>{label}</LegendLabel>
      <ToggleButtonGroup
        sx={{
          flexWrap: "wrap",
          maxWidth: "100%",
          rowGap: 0.5,
          // Room between wrapped rows for the wider touch areas.
          "@media (pointer: coarse)": { rowGap: 1.5 },
        }}
        exclusive
        size="small"
        value={value}
        disabled={disabled}
        aria-labelledby={labelId}
        onChange={(_, next: T | null) => (next !== null ? onChange(next) : onReselect?.())}
      >
        {options.map((option) => (
          <ToggleButton
            disabled={option.disabled || disabled}
            key={option.value}
            value={option.value}
            sx={{ gap: 0.75, maxWidth: "100%", overflowWrap: "anywhere" }}
          >
            {option.color ? <ColorDot color={option.color} /> : option.icon}
            {option.label}
          </ToggleButton>
        ))}
      </ToggleButtonGroup>
    </Box>
  );
}

/** Any number of several values. */
export function LegendFilters<T extends string | number>({
  label,
  selected,
  options,
  onToggle,
}: LegendFiltersProps<T>) {
  return (
    <LegendSection label={label}>
      <Box
        sx={{
          display: "flex",
          flexWrap: "wrap",
          gap: 0.75,
          "@media (pointer: coarse)": { rowGap: 2.5 },
        }}
      >
        {options.map((option) => (
          <FilterChip
            key={option.value}
            size="small"
            label={option.label}
            icon={option.icon}
            color={option.color}
            disabled={option.disabled}
            selected={selected.includes(option.value)}
            onClick={() => onToggle(option.value)}
          />
        ))}
      </Box>
    </LegendSection>
  );
}

/** An ordered colour scale with its ticks underneath. */
export function LegendScale({
  label,
  stops,
  shape = "steps",
  testIdPrefix,
}: LegendScaleProps & { testIdPrefix?: string }) {
  const bar = { height: 8, borderRadius: RADIUS.small } as const;
  // A gradient has its colours in one bar, so a stop without a label adds nothing here.
  const ticks = shape === "gradient" ? stops.filter((stop) => stop.label) : stops;
  return (
    <Box sx={{ mt: 1.25 }}>
      {label && <LegendLabel>{label}</LegendLabel>}
      {shape === "gradient" && (
        <Box
          aria-hidden
          sx={{
            ...bar,
            background: `linear-gradient(to right, ${stops.map((stop) => stop.color).join(", ")})`,
          }}
        />
      )}
      <Box
        component="ul"
        sx={{
          display: "flex",
          gap: shape === "steps" ? "2px" : 0,
          justifyContent: "space-between",
          m: 0,
          p: 0,
          listStyle: "none",
        }}
      >
        {ticks.map((stop) => (
          <Box
            component="li"
            key={`${stop.color}:${stop.label}`}
            sx={{ flex: shape === "steps" ? 1 : "0 1 auto", minWidth: 0, overflowWrap: "anywhere" }}
          >
            {shape === "steps" && (
              <Box
                aria-hidden
                data-testid={testIdPrefix ? `${testIdPrefix}-${stop.label}` : undefined}
                data-color={stop.color}
                sx={{
                  ...bar,
                  bgcolor: stop.color,
                  boxShadow: "inset 0 0 0 1px var(--omx-border-light)",
                }}
              />
            )}
            <Typography
              variant="overline"
              component="div"
              sx={{ textAlign: shape === "steps" ? "center" : undefined, mt: 0.25 }}
            >
              {stop.label}
            </Typography>
          </Box>
        ))}
      </Box>
    </Box>
  );
}

type HostKeyItem = LegendKeyItem & { testId?: string; dashArray?: readonly number[] };
function KeySwatch({
  color,
  shape = "dot",
  outline,
  opacity,
  label,
  size,
  dashedOutline,
  testId,
  dashArray,
}: HostKeyItem) {
  if (shape === "dot")
    return (
      <Box component="span" data-testid={testId} sx={{ display: "inline-flex", opacity }}>
        <ColorDot color={color} size={size} />
      </Box>
    );
  if (shape === "ring")
    return (
      <Box
        component="span"
        aria-hidden
        sx={{
          width: 12,
          height: 12,
          borderRadius: RADIUS.full,
          border: `2px solid ${color}`,
          flexShrink: 0,
        }}
      />
    );
  if (shape === "dashdot")
    return (
      <svg width="24" height="4" style={{ flexShrink: 0 }} aria-hidden="true">
        <line
          x1="0"
          y1="2"
          x2="24"
          y2="2"
          stroke={color}
          strokeWidth="3"
          strokeDasharray="6,3,2,3"
        />
      </svg>
    );
  if (shape === "area") {
    return (
      <Box
        component="span"
        role="img"
        aria-label={label}
        data-fill-color={color}
        data-fill-opacity={opacity}
        data-line-style={dashedOutline ? "dashed" : "solid"}
        sx={{
          position: "relative",
          flexShrink: 0,
          width: 20,
          height: 12,
          borderRadius: RADIUS.small,
          border: `1.5px ${dashedOutline ? "dashed" : "solid"} ${outline ?? color}`,
          overflow: "hidden",
          "&::before": {
            content: '""',
            position: "absolute",
            inset: 0,
            background: color,
            opacity,
          },
        }}
      />
    );
  }
  return (
    <Box
      component="span"
      aria-hidden
      data-testid={testId}
      data-line-opacity={opacity}
      data-line-dasharray={dashArray?.join(",")}
      sx={{
        flexShrink: 0,
        width: 20,
        borderTop: `3px ${shape === "dashed" ? "dashed" : "solid"} ${color}`,
        opacity,
      }}
    />
  );
}

/** What the colours and shapes on the map mean. */
export function LegendKey({
  label,
  items,
}: Omit<LegendKeyProps, "items"> & { items: readonly HostKeyItem[] }) {
  return (
    <Box sx={{ mt: label ? 1.25 : 0.75 }}>
      {label && <LegendLabel>{label}</LegendLabel>}
      <Box
        component="ul"
        sx={{
          display: "flex",
          flexWrap: "wrap",
          columnGap: 1.5,
          rowGap: 0.5,
          m: 0,
          p: 0,
          listStyle: "none",
        }}
      >
        {items.map((item) => (
          <Box
            component="li"
            key={`${item.shape}:${item.color}:${item.label}`}
            sx={{ display: "flex", alignItems: "center", gap: 0.75, minWidth: 0 }}
          >
            <KeySwatch {...item} />
            <Typography variant="caption">{item.label}</Typography>
          </Box>
        ))}
      </Box>
    </Box>
  );
}

const STATUS_COLOR: Record<LegendStatusProps["state"], string> = {
  loading: "text.secondary",
  empty: "text.secondary",
  zoom: "text.secondary",
  updated: "text.secondary",
  partial: "warning.main",
  stale: "warning.main",
  unavailable: "error.main",
};

/** Why the map shows what it shows, in one wording for every layer. */
export function LegendStatus({ state, at, children }: LegendStatusProps) {
  const t = useTranslations("map.legendStatus");
  const dates = useDateTimeFormat();
  if (state === "updated" && at == null && !children) return null;
  const time = at == null ? null : dates.recent(at);
  if (state === "updated" && !time && !children) return null;
  const text =
    state === "updated"
      ? t("updated", { time: time ?? "" })
      : state === "stale" && time
        ? t("staleSince", { time })
        : t(state);
  return (
    <Typography
      // A clock that ticks is not news worth announcing.
      role={state === "updated" ? undefined : "status"}
      variant="caption"
      component="div"
      sx={{ color: STATUS_COLOR[state], mt: 0.75 }}
    >
      {children ?? text}
    </Typography>
  );
}
