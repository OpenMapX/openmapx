"use client";

import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import FormControl from "@mui/material/FormControl";
import FormControlLabel from "@mui/material/FormControlLabel";
import FormGroup from "@mui/material/FormGroup";
import FormHelperText from "@mui/material/FormHelperText";
import FormLabel from "@mui/material/FormLabel";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import type {
  ConditionsAdministration,
  ConditionsConfiguration,
  ConditionsFeedDetail,
} from "@openmapx/core/api-contracts";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { DialogHeader } from "@/components/ui/DialogHeader";
import { useConditionsAdmin, useConditionsError } from "@/lib/admin/conditionsAdmin";
import { ErrorState } from "../shared/ErrorState";
import { MetaRow } from "../shared/MetaRow";
import { useConditionsActions } from "./ConditionsActions";
import { ConditionsTermChanges, ConditionsTerms } from "./ConditionsTerms";
import { FeedStateChip } from "./FeedStateChip";
import { useAmounts } from "./useAmounts";

/** What a traffic feed can be cut down to. The service refuses one that a feed does not offer, and names those it does. */
const OUTPUTS = ["speeds", "volumes", "channels", "overlays", "history"] as const;
/** What every traffic feed offers, to start a choice from. */
const COMMON_OUTPUTS = ["speeds", "overlays"] as const;
const ROLES = ["primary", "heavy"] as const;
const PURPOSES = ["display", "routing"] as const;
type Settings = ConditionsConfiguration["feeds"][string];

function Choices<const Name extends string>({
  label,
  help,
  names,
  value,
  onChange,
  nameOf,
  start = names,
}: {
  label: string;
  help: string;
  names: readonly Name[];
  /** What is chosen first when not everything is wanted. */
  start?: readonly Name[];
  /** Undefined keeps everything. */
  value: readonly string[] | undefined;
  onChange: (value: Name[] | undefined) => void;
  nameOf: (name: Name) => string;
}) {
  const t = useTranslations("adminConditions");
  const kept = (name: Name) => value === undefined || value.includes(name);
  return (
    <FormControl component="fieldset">
      <FormLabel component="legend">{label}</FormLabel>
      <FormGroup>
        <FormControlLabel
          control={
            <Checkbox
              size="small"
              checked={value === undefined}
              onChange={(event) => onChange(event.target.checked ? undefined : [...start])}
            />
          }
          label={t("settings.everything")}
        />
        <Box sx={{ pl: 3, display: "flex", flexWrap: "wrap", columnGap: 2 }}>
          {names.map((name) => (
            <FormControlLabel
              key={name}
              disabled={value === undefined}
              control={
                <Checkbox
                  size="small"
                  checked={kept(name)}
                  onChange={(event) =>
                    onChange(
                      names.filter((other) =>
                        other === name ? event.target.checked : kept(other),
                      ),
                    )
                  }
                />
              }
              label={nameOf(name)}
            />
          ))}
        </Box>
      </FormGroup>
      <FormHelperText sx={{ mx: 0 }}>{help}</FormHelperText>
    </FormControl>
  );
}

function FeedSettings({
  feed,
  current,
  administration,
}: {
  feed: ConditionsFeedDetail;
  current: Settings | undefined;
  administration: ConditionsAdministration;
}) {
  const t = useTranslations("adminConditions");
  const { review } = useConditionsActions();
  const [role, setRole] = useState(current?.role ?? feed.role);
  const [outputs, setOutputs] = useState(current?.options?.outputs);
  const [uses, setUses] = useState(current?.options?.uses);
  const [keepRaw, setKeepRaw] = useState(current?.options?.keepRaw !== false);
  const [perMinute, setPerMinute] = useState(String(current?.options?.perMinute ?? ""));
  const endpoints = Object.keys((feed.description?.resources as object | undefined) ?? {});
  const [intervals, setIntervals] = useState<Record<string, string>>(
    Object.fromEntries(
      Object.entries(current?.cadence ?? {}).map(([name, value]) => [name, String(value ?? "")]),
    ),
  );
  const whole = (value: string) => value === "" || /^[1-9]\d{0,6}$/.test(value);
  const valid =
    whole(perMinute) &&
    Object.values(intervals).every(whole) &&
    (uses === undefined || uses.length > 0);
  // An approval that ended stays ended: accepting terms is the other button's decision.
  const approving = feed.state === "not_selected" || feed.state === "review_required";
  const submit = () => {
    const cadence: Record<string, number | null> = {};
    for (const name of endpoints) {
      const value = intervals[name];
      if (value) cadence[name] = Number(value);
      else if (current?.cadence?.[name]) cadence[name] = null;
    }
    review(t("settings.review", { feed: feed.name }), {
      change: {
        feeds: {
          [feed.id]: {
            role,
            options: {
              ...(outputs === undefined ? {} : { outputs: [...outputs] }),
              ...(uses === undefined ? {} : { uses: [...uses] }),
              ...(keepRaw ? {} : { keepRaw: false as const }),
              ...(perMinute ? { perMinute: Number(perMinute) } : {}),
            },
            ...(Object.keys(cadence).length > 0 ? { cadence } : {}),
            ...(approving ? {} : { approve: false as const }),
          },
        },
      },
    });
  };
  return (
    <Stack component="section" sx={{ gap: 2 }}>
      <Typography variant="subtitle1" component="h3">
        {t("settings.title")}
      </Typography>
      {feed.product === "flow" && (
        <Choices
          label={t("settings.outputs")}
          help={t("settings.outputsHelp")}
          names={OUTPUTS}
          start={COMMON_OUTPUTS}
          value={outputs}
          onChange={setOutputs}
          nameOf={(output) => t("settings.output", { output })}
        />
      )}
      <Choices
        label={t("settings.uses")}
        help={t("settings.usesHelp")}
        names={PURPOSES}
        value={uses}
        onChange={setUses}
        nameOf={(purpose) => t("settings.purpose", { purpose })}
      />
      <TextField
        select
        size="small"
        label={t("polledBy")}
        value={role}
        onChange={(event) => setRole(event.target.value as typeof role)}
        helperText={
          administration.heavy.state === "enabled"
            ? t("settings.roleHelp")
            : t("heavy.state", { state: administration.heavy.state })
        }
      >
        {ROLES.map((name) => (
          <MenuItem
            key={name}
            value={name}
            disabled={
              name === "heavy" && administration.heavy.state !== "enabled" && role !== "heavy"
            }
          >
            {t("role", { role: name })}
          </MenuItem>
        ))}
      </TextField>
      {endpoints.map((name) => (
        <TextField
          key={name}
          size="small"
          label={t("settings.interval", { endpoint: name })}
          value={intervals[name] ?? ""}
          error={!whole(intervals[name] ?? "")}
          helperText={t("settings.intervalHelp")}
          onChange={(event) =>
            setIntervals((all) => ({ ...all, [name]: event.target.value.trim() }))
          }
          slotProps={{ htmlInput: { inputMode: "numeric" } }}
        />
      ))}
      <TextField
        size="small"
        label={t("settings.perMinute")}
        value={perMinute}
        error={!whole(perMinute)}
        helperText={t("settings.perMinuteHelp")}
        onChange={(event) => setPerMinute(event.target.value.trim())}
        slotProps={{ htmlInput: { inputMode: "numeric" } }}
      />
      <FormControlLabel
        control={
          <Checkbox checked={keepRaw} onChange={(event) => setKeepRaw(event.target.checked)} />
        }
        label={t("settings.keepRaw")}
      />
      <Box>
        <Button variant={approving ? "contained" : "outlined"} disabled={!valid} onClick={submit}>
          {t(approving ? "settings.reviewApproval" : "settings.reviewChange")}
        </Button>
      </Box>
    </Stack>
  );
}

/** One feed: how it stands, what its review covers and what is kept of it. */
export function FeedDialog({
  id,
  administration,
  onClose,
}: {
  id: string;
  administration: ConditionsAdministration;
  onClose: () => void;
}) {
  const t = useTranslations("adminConditions");
  const common = useTranslations("common");
  const { interval: every } = useAmounts();
  const errorText = useConditionsError();
  const { queries } = useConditionsAdmin();
  const query = useQuery(queries.feed(id));
  const configuration = useQuery(queries.configuration());
  const feed = query.data;
  const failed = query.isError ? query : configuration.isError ? configuration : null;
  const kept = feed?.kept;
  const settable =
    feed && !["disabled", "unavailable", "unknown"].includes(feed.state) && configuration.data;
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth scroll="paper">
      <DialogHeader title={feed?.name ?? id} onClose={onClose} />
      <DialogContent dividers>
        {(query.isPending || configuration.isPending) && !failed && (
          <Box role="status" aria-label={common("loading")} sx={{ textAlign: "center", py: 3 }}>
            <CircularProgress size={24} />
          </Box>
        )}
        {failed && (
          <ErrorState
            message={errorText(failed.error)}
            onRetry={() => {
              void query.refetch();
              void configuration.refetch();
            }}
          />
        )}
        {feed && (
          <Stack sx={{ gap: 2.5 }}>
            <Stack sx={{ gap: 0.75 }}>
              <MetaRow label={t("feeds.standing")} value={<FeedStateChip feed={feed} />} />
              <MetaRow label={t("feedId")} value={feed.id} />
              <MetaRow label={t("operator")} value={feed.operator} />
              <MetaRow label={t("intervalNow")} value={every(feed.cadenceSec)} />
              <MetaRow label={t("account")} value={feed.accounts.join(", ") || undefined} />
              <MetaRow
                label={t("stored")}
                value={
                  kept &&
                  t("keptRecords", {
                    features: kept.features,
                    situations: kept.situations,
                    offers: kept.offers,
                    readings: kept.readings,
                    rawFiles: kept.rawFiles,
                  })
                }
              />
            </Stack>
            {feed.disabled && (
              <Alert severity="info">
                {t("disabledBecause")} <span lang="en">{feed.disabled}</span>
              </Alert>
            )}
            {feed.credentials && (
              <Alert severity={feed.selected ? "warning" : "info"}>
                {t("gap", {
                  reason: feed.credentials.reason,
                  names: feed.credentials.names.join(", "),
                })}
              </Alert>
            )}
            {feed.held && (
              <Alert severity="warning">
                {t("review.held", {
                  uses: feed.held.uses.map((use) => t("use", { use })).join(", "),
                  reason: feed.held.reason,
                })}
              </Alert>
            )}
            {feed.changes && <ConditionsTermChanges changes={feed.changes} />}
            {feed.description && (
              <Stack component="section" sx={{ gap: 1 }}>
                <Typography variant="subtitle1" component="h3">
                  {t("terms.title")}
                </Typography>
                <ConditionsTerms description={feed.description} />
              </Stack>
            )}
            {settable && (
              <FeedSettings
                // A change that was applied meanwhile starts the form afresh.
                key={JSON.stringify(configuration.data.feeds[feed.id] ?? null)}
                feed={feed}
                current={configuration.data.feeds[feed.id]}
                administration={administration}
              />
            )}
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{common("close")}</Button>
      </DialogActions>
    </Dialog>
  );
}
