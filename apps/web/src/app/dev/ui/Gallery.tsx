"use client";

import BookmarkBorderIcon from "@mui/icons-material/BookmarkBorder";
import DirectionsIcon from "@mui/icons-material/Directions";
import MoreVertIcon from "@mui/icons-material/MoreVert";
import ScheduleIcon from "@mui/icons-material/Schedule";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import IconButton from "@mui/material/IconButton";
import Paper from "@mui/material/Paper";
import { useColorScheme } from "@mui/material/styles";
import Tab from "@mui/material/Tab";
import Tabs from "@mui/material/Tabs";
import TextField from "@mui/material/TextField";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Typography from "@mui/material/Typography";
import { type ReactNode, useState } from "react";
import { AdminThemeProvider } from "@/components/admin/shared/AdminThemeProvider";
import { SwitchRow } from "@/components/settings/settingsPrimitives";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { DialogHeader } from "@/components/ui/DialogHeader";
import { EmptyState } from "@/components/ui/EmptyState";
import { FilterChip } from "@/components/ui/FilterChip";
import { ResultNotice } from "@/components/ui/ResultNotice";
import { PopupCard } from "@/integration-api/components/PopupCard";
import {
  LegendChoice,
  LegendFilters,
  LegendKey,
  LegendScale,
  LegendStatus,
  LegendSwitch,
} from "@/integration-api/overlay/legendKit";
import { OverlayLegend } from "@/integration-api/overlay/OverlayLegend";
import { RADIUS } from "@/integration-api/runtime/theme";

const TEXT = [
  ["h5", "Page title · 24"],
  ["h6", "Panel and dialog title · 22"],
  ["subtitle1", "Section heading · 16"],
  ["body1", "Row title · 16"],
  ["subtitle2", "Emphasis · 14"],
  ["body2", "Default text and controls · 14"],
  ["caption", "Secondary detail · 12"],
  ["overline", "Scale ticks · 11"],
] as const;
const ROLES = ["primary", "success", "warning", "error", "info"] as const;
const SEVERITIES = ["minor", "moderate", "major", "critical"] as const;
const CROWDING = ["low", "medium", "high", "overcrowded"] as const;
const MAGNITUDE = { text: "M 5.4", color: "#f97316" };
const TAGS = [
  { text: "Yellow alert", tone: "moderate" },
  { text: "Closed", color: "#cc0033" },
] as const;
const KINDS = [
  { value: "closure", label: "Closure", color: "#7e0023" },
  { value: "roadworks", label: "Roadworks", color: "#ff9933" },
];
const KEY = [
  { label: "Now", color: "#ff9933", shape: "line" },
  { label: "Planned", color: "#ff9933", shape: "dashed" },
  { label: "Burned area", color: "#8b6f47", outline: "#5f4630", shape: "area" },
] as const;
const DEPTHS = [
  { color: "#ff4500", label: "0–33 km" },
  { color: "#ffd700", label: "33–150" },
  { color: "#1e90ff", label: "150–500" },
  { color: "#8b00ff", label: "500+" },
];

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Paper variant="outlined" component="section" sx={{ p: 2.5, minWidth: 0 }}>
      <Typography variant="subtitle1" component="h2" sx={{ mb: 1.5 }}>
        {title}
      </Typography>
      {children}
    </Paper>
  );
}

function Row({ children }: { children: ReactNode }) {
  return (
    <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1.25, mb: 1.5 }}>
      {children}
    </Box>
  );
}

function Controls() {
  const [mode, setMode] = useState("day");
  return (
    <>
      {(["contained", "tonal", "outlined", "text"] as const).map((variant) => (
        <Row key={variant}>
          <Button variant={variant} startIcon={<DirectionsIcon />}>
            Directions
          </Button>
          <Button variant={variant} size="small">
            Details
          </Button>
          <Button variant={variant} disabled>
            Disabled
          </Button>
          {variant !== "tonal" && (
            <Button variant={variant} color="error">
              Delete
            </Button>
          )}
        </Row>
      ))}
      <Row>
        <IconButton aria-label="Save">
          <BookmarkBorderIcon />
        </IconButton>
        <IconButton aria-label="More" size="small">
          <MoreVertIcon />
        </IconButton>
        <ToggleButtonGroup
          exclusive
          size="small"
          value={mode}
          aria-label="Period"
          onChange={(_, next) => next && setMode(next)}
        >
          <ToggleButton value="day">Day</ToggleButton>
          <ToggleButton value="week">Week</ToggleButton>
          <ToggleButton value="month">Month</ToggleButton>
        </ToggleButtonGroup>
      </Row>
    </>
  );
}

export function Gallery() {
  const { mode, setMode } = useColorScheme();
  const [on, setOn] = useState(true);
  const [tab, setTab] = useState(0);
  const [range, setRange] = useState("day");
  const [kinds, setKinds] = useState<string[]>(["closure"]);
  const [confirming, setConfirming] = useState(false);

  return (
    <Box
      component="main"
      sx={{ height: "100dvh", overflowY: "auto", bgcolor: "background.default" }}
    >
      <Box sx={{ maxWidth: 1240, mx: "auto", p: { xs: 2, md: 4 } }}>
        <Row>
          <Typography variant="h5" component="h1" sx={{ mr: "auto" }}>
            UI parts
          </Typography>
          <Button variant="outlined" onClick={() => setMode(mode === "dark" ? "light" : "dark")}>
            Switch colour scheme
          </Button>
        </Row>
        <Box
          sx={{
            display: "grid",
            gap: 2,
            alignItems: "start",
            gridTemplateColumns: { xs: "minmax(0, 1fr)", md: "repeat(2, minmax(0, 1fr))" },
          }}
        >
          <Part title="Text">
            {TEXT.map(([variant, label]) => (
              <Typography key={variant} variant={variant} component="p" sx={{ mb: 0.75 }}>
                {label}
              </Typography>
            ))}
          </Part>
          <Part title="Colours">
            <Row>
              {ROLES.map((role) => (
                <Box
                  key={role}
                  sx={{
                    px: 1.5,
                    py: 0.75,
                    borderRadius: RADIUS.field,
                    typography: "caption",
                    bgcolor: `${role}.main`,
                    color: `${role}.contrastText`,
                  }}
                >
                  {role}
                </Box>
              ))}
            </Row>
            <Row>
              {ROLES.map((role) => (
                <Box
                  key={role}
                  sx={{
                    px: 1.5,
                    py: 0.75,
                    borderRadius: RADIUS.field,
                    typography: "caption",
                    bgcolor: `${role}.soft`,
                    color: `${role}.onSoft`,
                  }}
                >
                  {role}
                </Box>
              ))}
            </Row>
            <Row>
              {SEVERITIES.map((severity) => (
                <Box
                  key={severity}
                  sx={{
                    px: 1.25,
                    py: 0.25,
                    borderRadius: RADIUS.full,
                    typography: "caption",
                    bgcolor: `severity.${severity}.soft`,
                    color: `severity.${severity}.text`,
                  }}
                >
                  {severity}
                </Box>
              ))}
            </Row>
            <Row>
              {CROWDING.map((level) => (
                <Typography key={level} variant="body2" sx={{ color: `crowding.${level}` }}>
                  {level}
                </Typography>
              ))}
            </Row>
          </Part>
          <Part title="Controls">
            <Controls />
          </Part>
          <Part title="Controls in admin">
            <AdminThemeProvider>
              <Controls />
            </AdminThemeProvider>
          </Part>
          <Part title="Chips, tabs and fields">
            <Row>
              <FilterChip label="Open now" selected={on} onClick={() => setOn(!on)} />
              <FilterChip
                label="With icon"
                icon={<ScheduleIcon />}
                selected={!on}
                onClick={() => setOn(!on)}
              />
              <FilterChip
                size="small"
                label="Moderate"
                color="#ff9933"
                selected={on}
                onClick={() => setOn(!on)}
              />
              <Chip label="Label" />
              <Chip size="small" label="Small label" />
            </Row>
            <Tabs value={tab} onChange={(_, next) => setTab(next)} sx={{ mb: 2 }}>
              <Tab label="Overview" />
              <Tab label="Reviews" />
            </Tabs>
            <TextField label="Name" defaultValue="Café Morgenrot" fullWidth />
          </Part>
          <Part title="Notices and states">
            {(["info", "success", "warning", "error"] as const).map((severity) => (
              <Alert key={severity} severity={severity} sx={{ mb: 1 }}>
                A {severity} notice with ordinary text.
              </Alert>
            ))}
            <ResultNotice
              tone="error"
              action={{ label: "Retry", kind: "retry", onClick: () => undefined }}
            >
              Couldn’t load this. Try again.
            </ResultNotice>
            <EmptyState title="No saved places yet">Save a place to find it here.</EmptyState>
          </Part>
          <Part title="Legend">
            <OverlayLegend
              title="Earthquakes"
              panelOpen
              layerVisible={on}
              loading={false}
              setLayerVisible={setOn}
              toggleAriaLabel="Show earthquakes"
            >
              <LegendChoice
                label="Time range"
                value={range}
                onChange={setRange}
                options={[
                  { value: "hour", label: "Hour" },
                  { value: "day", label: "Day" },
                  { value: "week", label: "Week" },
                ]}
              />
              <LegendFilters
                label="Type"
                selected={kinds}
                options={KINDS}
                onToggle={(kind) =>
                  setKinds((shown) =>
                    shown.includes(kind)
                      ? shown.filter((other) => other !== kind)
                      : [...shown, kind],
                  )
                }
              />
              <LegendScale label="Depth" stops={DEPTHS} />
              <LegendKey items={KEY} />
              <LegendSwitch
                label="Heat map"
                description="Shows where there are many"
                checked={on}
                onChange={setOn}
              >
                <LegendStatus state="zoom" />
              </LegendSwitch>
              <LegendStatus state="unavailable" />
            </OverlayLegend>
          </Part>
          <Part title="Map popup">
            <Paper elevation={3} sx={{ display: "inline-block", px: 2, py: 1.75 }}>
              <PopupCard
                title="12 km north-east of Testport"
                figure={MAGNITUDE}
                subtitle="Moderate"
                tags={TAGS}
                rows={[
                  { label: "Depth", value: "42.3 km" },
                  { label: "Time", value: "1 hour ago" },
                ]}
                facts={["Oceanic region, tsunami possible"]}
                notes={["Reported by the public, not checked."]}
                links={[{ label: "Event page", href: "https://example.org" }]}
              />
            </Paper>
          </Part>
          <Part title="Settings rows and dialogs">
            <SwitchRow
              label="Remember map view"
              description="Opens the map where you left it"
              checked={on}
              onChange={setOn}
            />
            <Paper variant="outlined" sx={{ my: 2, borderRadius: RADIUS.surface }}>
              <DialogHeader title="Dialog header" onClose={() => undefined} />
            </Paper>
            <Button variant="outlined" color="error" onClick={() => setConfirming(true)}>
              Delete list
            </Button>
            <ConfirmDialog
              open={confirming}
              title="Delete “Summer trip”?"
              message="The list and its 12 places are removed. This cannot be undone."
              confirmLabel="Delete"
              confirmColor="error"
              onConfirm={() => setConfirming(false)}
              onCancel={() => setConfirming(false)}
            />
          </Part>
        </Box>
      </Box>
    </Box>
  );
}
