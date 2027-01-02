"use client";

import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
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
import type { ConditionsAdministration, ConditionsFeedDetail } from "@openmapx/core/api-contracts";
import { useQuery } from "@tanstack/react-query";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { DialogHeader } from "@/components/ui/DialogHeader";
import { useConditionsAdmin, useConditionsError } from "@/lib/admin/conditionsAdmin";
import { ErrorState } from "../shared/ErrorState";
import { MetaRow } from "../shared/MetaRow";
import { useConditionsActions } from "./ConditionsActions";
import { ConditionsTermChanges, ConditionsTerms } from "./ConditionsTerms";
import { FeedDataSummary } from "./FeedData";
import { FeedEndpoints, LeftOutSources } from "./FeedEndpoints";
import { FeedStateChip } from "./FeedStateChip";
import { isHeld, passesByItself } from "./feedStanding";
import { HeldFeed } from "./HeldFeed";
import { HeldUses } from "./HeldUses";
import { ServiceDetails } from "./ServiceDetails";
import { NextTrial, OverLimit } from "./TrialState";
import { useAmounts } from "./useAmounts";

const ROLES = ["primary", "heavy"] as const;
/** The reasons a feed is held for that the measurement of its load can explain. */
const MEASURED: ReadonlySet<string> = new Set(["trial", "budget", "no_room"]);
const PURPOSES = ["display", "routing"] as const;
interface Choice<Name extends string> {
  name: Name;
  label: string;
  /** It is nothing without one of these. */
  needs?: readonly string[];
}

/** Whether something a choice needs is kept. */
const usable = (needs: readonly string[] | undefined, kept: readonly string[]) =>
  !needs?.length || needs.some((name) => kept.includes(name));

/** What is left of a choice once everything that needs something else is gone with it. */
function consistent<Name extends string>(choices: readonly Choice<Name>[], kept: Name[]): Name[] {
  const left = choices.flatMap(({ name, needs }) =>
    kept.includes(name) && usable(needs, kept) ? [name] : [],
  );
  return left.length === kept.length ? left : consistent(choices, left);
}

function Choices<Name extends string>({
  label,
  help,
  choices,
  value,
  onChange,
}: {
  label: string;
  help: string;
  choices: readonly Choice<Name>[];
  /** Undefined keeps everything. */
  value: readonly string[] | undefined;
  onChange: (value: Name[] | undefined) => void;
}) {
  const t = useTranslations("adminConditions");
  const format = useFormatter();
  const names = choices.map(({ name }) => name);
  const kept = names.filter((name) => value === undefined || value.includes(name));
  const labelOf = (wanted: string) => choices.find(({ name }) => name === wanted)?.label ?? wanted;
  return (
    <FormControl component="fieldset">
      <FormLabel component="legend">{label}</FormLabel>
      <FormGroup>
        <FormControlLabel
          control={
            <Checkbox
              size="small"
              checked={value === undefined}
              onChange={(event) => onChange(event.target.checked ? undefined : names)}
            />
          }
          label={t("settings.everything")}
        />
        <Box sx={{ pl: 3, display: "flex", flexWrap: "wrap", columnGap: 2 }}>
          {choices.map(({ name, label: text, needs }) => {
            const possible = usable(needs, kept);
            return (
              <FormControlLabel
                key={name}
                disabled={value === undefined || !possible}
                control={
                  <Checkbox
                    size="small"
                    checked={kept.includes(name)}
                    onChange={(event) =>
                      onChange(
                        consistent(
                          choices,
                          names.filter((other) =>
                            other === name ? event.target.checked : kept.includes(other),
                          ),
                        ),
                      )
                    }
                  />
                }
                label={
                  possible
                    ? text
                    : t("settings.outputNeeds", {
                        output: text,
                        needs: format.list((needs ?? []).map(labelOf), { type: "disjunction" }),
                      })
                }
              />
            );
          })}
        </Box>
      </FormGroup>
      <FormHelperText sx={{ mx: 0 }}>{help}</FormHelperText>
    </FormControl>
  );
}

function FeedSettings({
  feed,
  administration,
}: {
  feed: ConditionsFeedDetail;
  administration: ConditionsAdministration;
}) {
  const t = useTranslations("adminConditions");
  const { interval: every } = useAmounts();
  const { review } = useConditionsActions();
  const { choices, settings: current } = feed;
  const endpoints = choices?.endpoints ?? [];
  const maxPerMinute = choices?.maxPerMinute;
  const given = current?.role ?? feed.role;
  const [role, setRole] = useState(ROLES.find((name) => name === given));
  const [outputs, setOutputs] = useState(current?.options?.outputs);
  const [uses, setUses] = useState(current?.options?.uses);
  const [keepRaw, setKeepRaw] = useState(current?.options?.keepRaw !== false);
  const [perMinute, setPerMinute] = useState(String(current?.options?.perMinute ?? ""));
  const [intervals, setIntervals] = useState<Record<string, string>>(
    Object.fromEntries(
      Object.entries(current?.cadence ?? {}).map(([name, value]) => [name, String(value)]),
    ),
  );
  const within = (value: string, least: number, most = Number.POSITIVE_INFINITY) =>
    value === "" ||
    (/^[1-9]\d{0,6}$/.test(value) && Number(value) >= least && Number(value) <= most);
  const perMinuteValid = within(perMinute, 1, maxPerMinute);
  // Requests are strict, and leaving such a value out would change it.
  const newer =
    role === undefined ||
    (current?.options?.uses ?? []).some((use) => !PURPOSES.some((known) => known === use));
  const valid =
    !newer &&
    perMinuteValid &&
    endpoints.every((endpoint) => within(intervals[endpoint.role] ?? "", endpoint.minCadenceSec)) &&
    (uses === undefined || uses.length > 0);
  // An approval that ended stays ended: accepting terms is the other button's decision.
  const approving = feed.state === "not_selected" || feed.state === "review_required";
  const submit = () => {
    const cadence: Record<string, number | null> = {};
    for (const { role: name } of endpoints) {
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
              ...(uses === undefined
                ? {}
                : { uses: PURPOSES.filter((purpose) => uses.includes(purpose)) }),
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
      {choices && choices.outputs.length > 0 && (
        <Choices
          label={t("settings.outputs")}
          help={t("settings.outputsHelp")}
          choices={choices.outputs.map(({ name, title, needs }) => ({
            name,
            label: t("settings.output", { output: name, title }),
            needs,
          }))}
          value={outputs}
          onChange={setOutputs}
        />
      )}
      <Choices
        label={t("settings.uses")}
        help={t("settings.usesHelp")}
        choices={PURPOSES.map((name) => ({
          name,
          label: t("settings.purpose", { purpose: name }),
        }))}
        value={uses}
        onChange={setUses}
      />
      <TextField
        select
        size="small"
        label={feed.blocked === "received" ? t("settings.localProcess") : t("polledBy")}
        value={role ?? ""}
        onChange={(event) => setRole(event.target.value as typeof role)}
        helperText={
          feed.blocked === "received"
            ? t("settings.localProcessHelp")
            : administration.heavy.state === "enabled"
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
      {endpoints.map(({ role: name, minCadenceSec }) => (
        <TextField
          key={name}
          size="small"
          label={t("settings.interval", { endpoint: name })}
          value={intervals[name] ?? ""}
          error={!within(intervals[name] ?? "", minCadenceSec)}
          helperText={t("settings.intervalHelp", { interval: every(minCadenceSec) })}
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
        error={!perMinuteValid}
        helperText={
          maxPerMinute === undefined
            ? t("settings.perMinuteFree")
            : t("settings.perMinuteHelp", { max: maxPerMinute })
        }
        onChange={(event) => setPerMinute(event.target.value.trim())}
        slotProps={{ htmlInput: { inputMode: "numeric" } }}
      />
      {choices?.keepsRaw && (
        <FormControlLabel
          control={
            <Checkbox checked={keepRaw} onChange={(event) => setKeepRaw(event.target.checked)} />
          }
          label={t("settings.keepRaw")}
        />
      )}
      {newer && <Alert severity="warning">{t("newerSetting")}</Alert>}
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
  const { review } = useConditionsActions();
  const status = useQuery(queries.status()).data;
  const standing = status?.feeds.find((entry) => entry.id === id);
  const feed = query.data;
  const polled = feed?.selected === true && feed.blocked !== "received";
  const parts = useQuery({ ...queries.endpoints(id), enabled: polled }).data;
  const held = standing && isHeld(standing) ? standing.data?.held : undefined;
  const costs = useQuery({
    ...queries.costs(),
    enabled: held !== undefined && MEASURED.has(held.reason),
  }).data;
  const measured = held && costs?.capacity?.feeds.find((entry) => entry.id === id);
  const settable = feed && !["disabled", "unavailable", "unknown"].includes(feed.state);
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth scroll="paper">
      <DialogHeader title={feed?.name ?? id} onClose={onClose} />
      <DialogContent dividers>
        {query.isPending && (
          <Box role="status" aria-label={common("loading")} sx={{ textAlign: "center", py: 3 }}>
            <CircularProgress size={24} />
          </Box>
        )}
        {query.isError && (
          <ErrorState message={errorText(query.error)} onRetry={() => void query.refetch()} />
        )}
        {feed && (
          <Stack sx={{ gap: 2.5 }}>
            <Stack sx={{ gap: 0.75 }}>
              <MetaRow
                label={t("feeds.standing")}
                value={<FeedStateChip feed={feed} denied={standing?.denied} />}
              />
              <MetaRow label={t("feedId")} value={feed.id} />
              <MetaRow label={t("operator")} value={feed.operator} />
              {feed.accessMode === "bulk" && feed.blocked !== "received" && (
                <MetaRow label={t("intervalNow")} value={every(feed.cadenceSec)} />
              )}
              {feed.selected && (
                <>
                  <MetaRow
                    label={t("status.taken")}
                    value={standing ? t("adoption", { adoption: standing.adoption }) : t("unknown")}
                  />
                  <MetaRow
                    label={t("data.label")}
                    value={
                      standing ? (
                        <FeedDataSummary
                          data={standing.data}
                          accessMode={feed.accessMode}
                          blocked={feed.blocked}
                        />
                      ) : (
                        t("unknown")
                      )
                    }
                  />
                </>
              )}
              <MetaRow label={t("account")} value={feed.accounts.join(", ") || undefined} />
              {!!parts?.endpoints.length && (
                <FeedEndpoints endpoints={parts.endpoints} feed={standing} />
              )}
            </Stack>
            {standing?.denied && <Alert severity="info">{t("waiting.denied")}</Alert>}
            {standing && isHeld(standing) && (
              <Alert severity={passesByItself(standing) ? "info" : "warning"}>
                {measured?.overLimit && held ? (
                  <>
                    <AlertTitle>{t("costs.stopped", { feed: id })}</AlertTitle>
                    <OverLimit over={measured.overLimit} />
                    <ServiceDetails message={held.message} />
                  </>
                ) : (
                  <HeldFeed held={held}>
                    <NextTrial retry={measured?.retry} />
                  </HeldFeed>
                )}
              </Alert>
            )}
            {!!parts?.leftOut.length && <LeftOutSources sources={parts.leftOut} />}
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
              <HeldUses held={feed.held}>
                {settable && feed.state !== "received" && (
                  <Button
                    onClick={() =>
                      review(t("settings.review", { feed: feed.name }), {
                        change: { feeds: { [feed.id]: {} } },
                      })
                    }
                  >
                    {t("review.storedReview")}
                  </Button>
                )}
              </HeldUses>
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
                key={JSON.stringify(feed.settings ?? null)}
                feed={feed}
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
