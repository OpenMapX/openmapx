"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { getConditionsPreset, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import {
  type ConditionsChange,
  type ConditionsConfiguration,
  conditionsPreviewBodySchema,
} from "@openmapx/core/api-contracts";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type FormEvent, useRef, useState } from "react";
import {
  useConditionsAction,
  useConditionsAdmin,
  useConditionsError,
} from "@/lib/admin/conditionsAdmin";
import { downloadFile } from "@/lib/downloadFile";
import { ErrorState } from "../shared/ErrorState";
import { useConditionsActions } from "./ConditionsActions";
import { ConditionsCosts } from "./ConditionsCosts";
import { asRequest } from "./conditionsDecision";

type Capacity = NonNullable<ConditionsConfiguration["capacity"]>;
const GIGABYTE = 1e9;
const SIZES = [
  "databaseBytes",
  "reserveBytes",
  "databaseWritesPerDay",
  "deviceWritesPerDay",
  "downloadPerDay",
  "peakMemoryBytes",
  "maintenanceBytes",
  "peerEgressPerDay",
] as const;
/** Every limit but the area; the factor alone is no size. */
const AMOUNTS = [...SIZES, "cpuMsPerDay", "deviceWriteFactor"] as const;
const SIDES = ["west", "south", "east", "north"] as const;
const PRESETS = ["regional", "national", "publisher"] as const;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

/** A decimal typed in the reader's own notation; empty takes the limit back, NaN is no number. */
const decimal = (value: string): number | null =>
  value.trim() === "" ? null : Number(value.trim().replace(",", "."));

function LimitsForm({ capacity }: { capacity: Capacity }) {
  const t = useTranslations("adminConditions");
  const { review } = useConditionsActions();
  const [values, setValues] = useState<Record<string, string>>({
    ...Object.fromEntries(
      SIZES.map((name) => [name, capacity[name] ? String(capacity[name] / GIGABYTE) : ""]),
    ),
    cpuMsPerDay: String(capacity.cpuMsPerDay ?? ""),
    deviceWriteFactor: String(capacity.deviceWriteFactor ?? ""),
    ...Object.fromEntries(SIDES.map((side, index) => [side, String(capacity.area?.[index] ?? "")])),
  });
  const number = (name: string) => decimal(values[name] ?? "");
  const positive = (name: string) => {
    const value = number(name);
    if (value === null) return true;
    if (!Number.isFinite(value) || value <= 0) return false;
    if (name === "deviceWriteFactor") return true;
    const stored = name === "cpuMsPerDay" ? value : Math.round(value * GIGABYTE);
    return Number.isSafeInteger(stored) && stored > 0;
  };
  const box = SIDES.map(number);
  const [west, south, east, north] = box;
  const noBox = box.every((side) => side === null);
  const boxFits =
    noBox ||
    (box.every((side) => side !== null && Number.isFinite(side)) &&
      Math.abs(west ?? 999) <= 180 &&
      Math.abs(east ?? 999) <= 180 &&
      Math.abs(south ?? 999) <= 90 &&
      Math.abs(north ?? 999) <= 90 &&
      (west ?? 0) < (east ?? 0) &&
      (south ?? 0) < (north ?? 0));
  const valid = AMOUNTS.every(positive) && boxFits;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    const next: NonNullable<ConditionsChange["capacity"]> = {
      ...Object.fromEntries(
        SIZES.map((name) => {
          const value = number(name);
          return [name, value === null ? null : Math.round(value * GIGABYTE)];
        }),
      ),
      cpuMsPerDay: number("cpuMsPerDay"),
      deviceWriteFactor: number("deviceWriteFactor"),
      area: noBox ? null : (box as [number, number, number, number]),
    };
    // Say only what differs, so that the review shows a change and not a form.
    const changed = Object.fromEntries(
      Object.entries(next).filter(
        ([name, value]) =>
          JSON.stringify(value) !== JSON.stringify(capacity[name as keyof Capacity] ?? null),
      ),
    );
    review(t("limits.review"), { change: { capacity: changed } });
  };
  const field = (name: string, error: boolean, helperText?: string) => (
    <TextField
      key={name}
      size="small"
      label={t("limits.name", { limit: name })}
      value={values[name] ?? ""}
      error={error}
      helperText={helperText}
      onChange={(event) => setValues((all) => ({ ...all, [name]: event.target.value }))}
      slotProps={{ htmlInput: { inputMode: "decimal" } }}
    />
  );
  return (
    <Stack component="form" onSubmit={submit} sx={{ gap: 2 }}>
      <Box
        sx={{
          display: "grid",
          gap: 2,
          gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 17rem), 1fr))",
        }}
      >
        {AMOUNTS.map((name) => field(name, !positive(name), t("limits.help", { limit: name })))}
      </Box>
      <Box component="fieldset" sx={{ border: 0, m: 0, p: 0, minWidth: 0 }}>
        <Typography component="legend" variant="subtitle2" sx={{ p: 0, mb: 1 }}>
          {t("limits.area")}
        </Typography>
        <Box
          sx={{
            display: "grid",
            gap: 2,
            gridTemplateColumns: "repeat(auto-fit, minmax(min(45%, 8rem), 1fr))",
          }}
        >
          {SIDES.map((side) => field(side, !boxFits))}
        </Box>
        <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mt: 0.5 }}>
          {t("limits.areaHelp")}
        </Typography>
      </Box>
      <Box>
        <Button type="submit" variant="contained" disabled={!valid}>
          {t("limits.review")}
        </Button>
      </Box>
    </Stack>
  );
}

/** What the selection takes, the limits it must keep, and ways to start from or carry over choices. */
export function LimitsTab({ instance }: { instance: string }) {
  const t = useTranslations("adminConditions");
  const errorText = useConditionsError();
  const { queries } = useConditionsAdmin();
  const { review } = useConditionsActions();
  const { admin, ask, pending, error } = useConditionsAction();
  const costs = useQuery(queries.costs());
  const configuration = useQuery(queries.configuration());
  const [preset, setPreset] = useState<(typeof PRESETS)[number]>("regional");
  const [fileError, setFileError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const capacity = configuration.data?.capacity;

  const startFromPreset = async () => {
    const area = capacity?.area?.join(",");
    const body = await ask(async () =>
      asRequest(
        {
          configuration: unwrapAdminResponse(
            await getConditionsPreset(preset, area ? { area } : {}, admin.write),
          ),
        },
        t,
      ),
    );
    if (body) review(t("preset.review", { preset }), body);
  };
  const read = async (file: File | undefined) => {
    setFileError(null);
    if (!file) return;
    try {
      if (file.size > MAX_FILE_BYTES) throw new Error("too large");
      const given: unknown = JSON.parse(await file.text());
      // The same shape the service takes, so that a wrong file is refused here.
      review(
        t("file.review", { file: file.name }),
        conditionsPreviewBodySchema.parse({ configuration: given }),
      );
    } catch {
      setFileError(t("file.unreadable", { file: file.name }));
    }
  };
  return (
    <Stack sx={{ gap: 2 }}>
      <Paper component="section" variant="outlined" sx={{ p: 2 }}>
        <Typography variant="subtitle1" component="h2" sx={{ mb: 0.5 }}>
          {t("limits.title")}
        </Typography>
        <Typography variant="body2" sx={{ color: "text.secondary", mb: 2, maxWidth: "68ch" }}>
          {t("limits.about")}
        </Typography>
        {configuration.isError && (
          <ErrorState
            message={errorText(configuration.error)}
            onRetry={() => void configuration.refetch()}
          />
        )}
        {configuration.isPending && <Skeleton variant="rounded" height={180} />}
        {configuration.data && (
          <LimitsForm key={JSON.stringify(capacity ?? {})} capacity={capacity ?? {}} />
        )}
      </Paper>

      <Paper component="section" variant="outlined" sx={{ p: 2 }}>
        <Typography variant="subtitle1" component="h2" sx={{ mb: 0.5 }}>
          {t("costs.title")}
        </Typography>
        <Typography variant="body2" sx={{ color: "text.secondary", mb: 1, maxWidth: "68ch" }}>
          {t("costs.about")}
        </Typography>
        {costs.isError && (
          <ErrorState message={errorText(costs.error)} onRetry={() => void costs.refetch()} />
        )}
        {costs.isPending && <Skeleton variant="rounded" height={180} />}
        {costs.data &&
          (costs.data.capacity && costs.data.capacity.feeds.length > 0 ? (
            <ConditionsCosts capacity={costs.data.capacity} />
          ) : (
            <Typography variant="body2">{t("costs.none")}</Typography>
          ))}
      </Paper>

      <Paper component="section" variant="outlined" sx={{ p: 2 }}>
        <Typography variant="subtitle1" component="h2" sx={{ mb: 0.5 }}>
          {t("preset.title")}
        </Typography>
        <Typography variant="body2" sx={{ color: "text.secondary", mb: 2, maxWidth: "68ch" }}>
          {t("preset.about")}
        </Typography>
        <Stack direction={{ xs: "column", sm: "row" }} sx={{ gap: 1.5, alignItems: "flex-start" }}>
          <TextField
            select
            size="small"
            label={t("preset.kind")}
            value={preset}
            onChange={(event) => setPreset(event.target.value as typeof preset)}
            helperText={t("preset.help", { preset })}
            sx={{ minWidth: { sm: 320 }, width: { xs: "100%", sm: "auto" } }}
          >
            {PRESETS.map((name) => (
              <MenuItem key={name} value={name}>
                {t("preset.name", { preset: name })}
              </MenuItem>
            ))}
          </TextField>
          <Button
            variant="outlined"
            // The area it is made for is the one that is set.
            disabled={pending || !configuration.data}
            onClick={() => void startFromPreset()}
          >
            {t("preset.apply")}
          </Button>
        </Stack>
        {error && (
          <Alert severity="error" sx={{ mt: 1.5 }}>
            {error}
          </Alert>
        )}
      </Paper>

      <Paper component="section" variant="outlined" sx={{ p: 2 }}>
        <Typography variant="subtitle1" component="h2" sx={{ mb: 0.5 }}>
          {t("file.title")}
        </Typography>
        <Typography variant="body2" sx={{ color: "text.secondary", mb: 1.5, maxWidth: "68ch" }}>
          {t("file.about")}
        </Typography>
        <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap" }}>
          <Button
            variant="outlined"
            disabled={!configuration.data}
            onClick={() =>
              void downloadFile(
                new Blob([JSON.stringify(configuration.data, null, 2)], {
                  type: "application/json",
                }),
                `${instance}-conditions.json`,
              )
            }
          >
            {t("file.save")}
          </Button>
          <Button variant="outlined" onClick={() => input.current?.click()}>
            {t("file.open")}
          </Button>
          <input
            ref={input}
            hidden
            type="file"
            accept="application/json,.json"
            aria-label={t("file.open")}
            onChange={(event) => {
              void read(event.target.files?.[0]);
              event.target.value = "";
            }}
          />
        </Stack>
        {fileError && (
          <Alert severity="error" sx={{ mt: 1.5 }}>
            {fileError}
          </Alert>
        )}
      </Paper>
    </Stack>
  );
}
