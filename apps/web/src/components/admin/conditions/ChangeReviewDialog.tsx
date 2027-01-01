"use client";

import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import Accordion from "@mui/material/Accordion";
import AccordionDetails from "@mui/material/AccordionDetails";
import AccordionSummary from "@mui/material/AccordionSummary";
import Alert from "@mui/material/Alert";
import AlertTitle from "@mui/material/AlertTitle";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Checkbox from "@mui/material/Checkbox";
import CircularProgress from "@mui/material/CircularProgress";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import FormControlLabel from "@mui/material/FormControlLabel";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { ApiClientError } from "@openmapx/core";
import {
  applyConditionsChange,
  getConditionsDecision,
  unwrapAdminResponse,
} from "@openmapx/core/api-admin-sdk";
import type {
  ConditionsDecision,
  ConditionsPreview,
  ConditionsPreviewBody,
} from "@openmapx/core/api-contracts";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { DialogHeader } from "@/components/ui/DialogHeader";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import {
  conditionsErrorCode,
  useConditionsAction,
  useConditionsError,
} from "@/lib/admin/conditionsAdmin";
import { useAdminToast } from "../shared/AdminToast";
import { ErrorState } from "../shared/ErrorState";
import { MetaRow } from "../shared/MetaRow";
import { ConditionsCosts } from "./ConditionsCosts";
import { ConditionsTermChanges, ConditionsTerms } from "./ConditionsTerms";
import { type Blocker, decisionBlockers } from "./conditionsDecision";
import { ServiceText } from "./ServiceText";
import { useAmounts } from "./useAmounts";

type FeedPreview = ConditionsPreview["feeds"][number];

export function Blockers({ blockers, title }: { blockers: readonly Blocker[]; title: string }) {
  const t = useTranslations("adminConditions");
  return (
    <Alert severity="error">
      <AlertTitle>{title}</AlertTitle>
      <Box component="ul" sx={{ m: 0, pl: 2.5, listStyle: "disc" }}>
        {blockers.map((blocker) => (
          <Box
            component="li"
            key={`${blocker.code}:${blocker.feed ?? ""}:${blocker.message}`}
            sx={{ overflowWrap: "anywhere" }}
          >
            {blocker.feed ? <strong>{`${blocker.feed}: `}</strong> : null}
            {t("blocker", { code: blocker.code })}
            {/* The service words the particulars, and words them in English. */}
            <Typography variant="body2" lang="en">
              {blocker.message}
            </Typography>
            <Typography variant="body2" lang="en">
              {blocker.remedy}
            </Typography>
          </Box>
        ))}
      </Box>
    </Alert>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Stack component="section" sx={{ gap: 1 }}>
      <Typography variant="subtitle1" component="h3">
        {title}
      </Typography>
      {children}
    </Stack>
  );
}

function ReleasePart({ release }: { release: NonNullable<ConditionsPreview["release"]> }) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  const named = ({ sequence, digest, publisher }: typeof release.to) =>
    t("release.named", {
      sequence: String(sequence),
      digest: digest.slice(0, 12),
      publisher: publisher ?? t("release.thisImage"),
    });
  return (
    <Section title={t("review.release")}>
      <MetaRow
        label={t("release.from")}
        value={release.from ? named(release.from) : t("release.none")}
      />
      <MetaRow label={t("release.to")} value={named(release.to)} />
      <MetaRow label={t("release.contents")} value={t("release.kind", { kind: release.kind })} />
      <MetaRow label={t("release.importers")} value={release.families.join(", ") || undefined} />
      <MetaRow
        label={t("release.trustedUntil")}
        value={release.trust?.currentUntil && format.dateTime(release.trust.currentUntil)}
      />
      <MetaRow
        label={t("release.retires")}
        value={
          release.retired.length > 0
            ? release.retired
                .map(({ id, reason, replacement }) =>
                  replacement ? `${id}: ${reason} (${replacement})` : `${id}: ${reason}`,
                )
                .join("; ")
            : undefined
        }
      />
    </Section>
  );
}

function FeedPart({
  feed,
  restored,
  onRestore,
  open,
}: {
  feed: FeedPreview;
  restored: boolean;
  onRestore: (restore: boolean) => void;
  open: boolean;
}) {
  const t = useTranslations("adminConditions");
  const { interval: every } = useAmounts();
  const { outputs, interval, held, credentials } = feed;
  const list = (values: readonly string[]) => values.join(", ");
  const parts = (names: readonly string[]) =>
    list(names.map((output) => t("settings.output", { output, title: output })));
  return (
    <Accordion variant="outlined" disableGutters defaultExpanded={open}>
      <AccordionSummary expandIcon={<ExpandMoreIcon />}>
        <Stack sx={{ gap: 0.25, minWidth: 0 }}>
          <Typography variant="body1" component="span" sx={{ overflowWrap: "anywhere" }}>
            {feed.id}
          </Typography>
          <Typography
            variant="body2"
            component="span"
            sx={{
              color: "text.secondary",
              display: "block",
              "&::first-letter": { textTransform: "uppercase" },
            }}
          >
            {feed.actions.map((action) => t("review.action", { action })).join(", ") ||
              t("review.noAction")}
          </Typography>
        </Stack>
      </AccordionSummary>
      <AccordionDetails>
        <Stack sx={{ gap: 1 }}>
          {feed.changes && <ConditionsTermChanges changes={feed.changes} />}
          <MetaRow label={t("polledBy")} value={t("role", { role: feed.role })} />
          {interval && (
            <MetaRow
              label={t("review.interval")}
              value={
                interval.was === undefined
                  ? every(interval.now)
                  : t("review.fromTo", {
                      from: every(interval.was),
                      to: every(interval.now),
                    })
              }
            />
          )}
          {interval?.gapSec ? (
            <Alert severity="warning">{t("review.gap", { gap: every(interval.gapSec) })}</Alert>
          ) : null}
          {outputs && (
            <>
              <MetaRow label={t("review.keeps")} value={parts(outputs.kept)} />
              <MetaRow label={t("review.adds")} value={parts(outputs.adds)} />
              {outputs.removes.length > 0 && (
                <Alert severity="warning">
                  {t("review.removes", {
                    outputs: parts(outputs.removes),
                    readings: outputs.stored?.readings ?? 0,
                    situations: outputs.stored?.situations ?? 0,
                  })}
                </Alert>
              )}
              {outputs.ends.map((what) => (
                <MetaRow
                  key={what}
                  label={t("review.ends")}
                  value={
                    <Typography variant="body2" lang="en">
                      {what}
                    </Typography>
                  }
                />
              ))}
              {outputs.peers.map(({ audience, gains, loses }) => (
                <MetaRow
                  key={audience}
                  label={audience}
                  value={[
                    gains.length ? t("review.peerGains", { outputs: parts(gains) }) : "",
                    loses.length ? t("review.peerLoses", { outputs: parts(loses) }) : "",
                  ]
                    .filter(Boolean)
                    .join(", ")}
                />
              ))}
            </>
          )}
          {feed.unused && (
            <Alert severity="warning">
              {t("review.unused")} <span lang="en">{feed.unused}</span>
            </Alert>
          )}
          {credentials && (
            <Alert severity="info">
              {t("gap", { reason: credentials.reason, names: list(credentials.names) })}
            </Alert>
          )}
          {held && (
            <Alert severity="warning">
              <AlertTitle>
                {t("review.held", {
                  uses: held.uses.map((use) => t("use", { use })).join(", "),
                  reason: held.reason,
                })}
              </AlertTitle>
              <FormControlLabel
                control={
                  <Checkbox
                    checked={restored}
                    onChange={(event) => onRestore(event.target.checked)}
                  />
                }
                label={t("review.restore")}
              />
            </Alert>
          )}
          {feed.description && <ConditionsTerms description={feed.description} />}
        </Stack>
      </AccordionDetails>
    </Accordion>
  );
}

/** The body with the named feed's stored records covered by the approval, or not. */
function withRestored(
  body: ConditionsPreviewBody,
  id: string,
  restore: boolean,
): ConditionsPreviewBody {
  const given = body.change?.feeds?.[id];
  const { retained: _, ...rest } = given ?? {};
  return {
    change: {
      ...body.change,
      feeds: { ...body.change?.feeds, [id]: restore ? { ...rest, retained: true } : rest },
    },
  };
}

const MANY_FEEDS = 3;
/** The blocker of a change whose rest was being tried when the service was asked. */
const UNDECIDED = "undecided";

/**
 * The one way a change reaches the service: what it comes to, then the reason,
 * then exactly that. What it takes away stands first, as it takes effect
 * first. Anything that stands in the way blocks the button and says why.
 */
export function ChangeReviewDialog({
  title,
  body: initial,
  onClose,
}: {
  title: string;
  body: ConditionsPreviewBody;
  onClose: () => void;
}) {
  const t = useTranslations("adminConditions");
  const common = useTranslations("common");
  const errorText = useConditionsError();
  const format = useAdminFormat();
  const showToast = useAdminToast();
  const { admin, pending, error, reset, run } = useConditionsAction();
  const [body, setBody] = useState(initial);
  const [attempt, setAttempt] = useState(0);
  const [reason, setReason] = useState("");
  /** Accepted for one preview only: another one is another question. */
  const [accepted, setAccepted] = useState<{ digest: string; terms: boolean; code: boolean }>({
    digest: "",
    terms: false,
    code: false,
  });
  const [stale, setStale] = useState(false);
  const [outcome, setOutcome] = useState<ConditionsDecision | null>(null);
  const [notApplied, setNotApplied] = useState(false);
  /** When the same result was found again. */
  const [unchangedAt, setUnchangedAt] = useState<Date | null>(null);
  const query = useQuery(admin.queries.preview(body, attempt));
  const preview = query.data;

  const given = accepted.digest === preview?.digest ? accepted : { terms: false, code: false };
  const accept = (part: Partial<typeof given>) =>
    preview && setAccepted({ digest: preview.digest, ...given, ...part });
  const approved = preview?.feeds.filter((feed) => feed.actions.includes("approve")) ?? [];
  const code = preview?.release?.code ?? [];
  const publisher = preview?.release?.to.publisher;
  const nothing =
    !!preview &&
    preview.feeds.length === 0 &&
    preview.restricts.length === 0 &&
    !preview.release &&
    preview.pin === undefined &&
    !preview.change.capacity &&
    !preview.change.local;
  const uncertain = error?.code === "CONDITIONS_UNCERTAIN";
  const ready =
    !!preview &&
    !nothing &&
    preview.blockers.length === 0 &&
    reason.trim().length > 0 &&
    (approved.length === 0 || given.terms) &&
    (code.length === 0 || given.code);

  const again = () => {
    setAttempt((value) => value + 1);
    setOutcome(null);
    setNotApplied(false);
    setUnchangedAt(null);
    reset();
  };
  const settle = (decision: ConditionsDecision) => {
    if (decision.outcome === "committed") {
      showToast(t("review.applied", { revision: String(decision.revision ?? "") }));
      onClose();
    } else setOutcome(decision);
  };
  const apply = async () => {
    if (!preview) return;
    setStale(false);
    setNotApplied(false);
    const decision = await run(async () => {
      try {
        return unwrapAdminResponse(
          await applyConditionsChange(
            {
              ...body,
              expected: { revision: preview.revision, digest: preview.digest },
              ...(code.length > 0 && publisher
                ? { code: { publisher, digests: code.map(({ digest }) => digest) } }
                : {}),
              reason: reason.trim(),
            },
            admin.write,
          ),
        );
      } catch (thrown) {
        if (conditionsErrorCode(thrown) !== "CONDITIONS_STALE") throw thrown;
        // Show what it comes to now. Nothing of the old preview was applied.
        setStale(true);
        setAttempt((value) => value + 1);
        return undefined;
      }
    });
    if (decision) settle(decision);
  };
  const lookUp = async () => {
    if (!preview) return;
    const decision = await run(async () => {
      try {
        return unwrapAdminResponse(await getConditionsDecision(preview.digest, admin.write));
      } catch (thrown) {
        if (!(thrown instanceof ApiClientError) || thrown.status !== 404) throw thrown;
        setNotApplied(true);
        return undefined;
      }
    });
    if (!decision) return;
    setUnchangedAt(JSON.stringify(decision) === JSON.stringify(outcome) ? new Date() : null);
    settle(decision);
  };

  const refused = outcome ? decisionBlockers(outcome) : [];
  // The service keeps what is taken away on record before it tries the rest. It stays
  // undecided if the service stopped meanwhile, so the page cannot promise an end.
  const maybeTrying =
    outcome?.outcome === "restricted" && refused.some(({ code: why }) => why === UNDECIDED);
  return (
    <Dialog open onClose={onClose} busy={pending} maxWidth="md" fullWidth scroll="paper">
      <DialogHeader title={title} onClose={onClose} closeDisabled={pending} />
      <DialogContent dividers>
        <Stack sx={{ gap: 2.5 }}>
          <Box role="status" sx={{ "&:empty": { mb: -2.5 } }}>
            {stale && preview && <Alert severity="warning">{t("review.stale")}</Alert>}
            {notApplied && <Alert severity="info">{t("review.notApplied")}</Alert>}
            {unchangedAt && (
              <Alert severity="info">
                {t("review.unchanged", { time: format.preciseTime(unchangedAt) })}
              </Alert>
            )}
          </Box>
          {outcome && (
            <Alert
              severity={outcome.outcome === "restricted" ? "warning" : "error"}
              action={
                maybeTrying ? (
                  <Button
                    color="inherit"
                    size="small"
                    disabled={pending}
                    onClick={() => void lookUp()}
                  >
                    {t("review.lookAgain")}
                  </Button>
                ) : undefined
              }
            >
              {t("review.outcome", {
                outcome: outcome.outcome,
                revision: String(outcome.revision ?? ""),
              })}
              {maybeTrying && ` ${t("review.maybeTrying")}`}
            </Alert>
          )}
          {refused.length > 0 && <Blockers blockers={refused} title={t("review.refusedBy")} />}
          {query.isPending && (
            <Stack direction="row" role="status" sx={{ gap: 1.5, alignItems: "center", py: 3 }}>
              <CircularProgress size={20} aria-hidden="true" />
              <Typography variant="body2">{t("review.loading")}</Typography>
            </Stack>
          )}
          {query.isError && <ErrorState message={errorText(query.error)} onRetry={again} />}
          {nothing && <Alert severity="info">{t("review.nothing")}</Alert>}
          {preview && (
            <>
              {preview.blockers.length > 0 && (
                <Blockers blockers={preview.blockers} title={t("review.blocked")} />
              )}
              {preview.restricts.length > 0 && (
                <Section title={t("review.restricts")}>
                  <Typography variant="body2" sx={{ color: "text.secondary" }}>
                    {t("review.restrictsNote")}
                  </Typography>
                  <Box component="ul" sx={{ m: 0, pl: 2.5, listStyle: "disc" }}>
                    {preview.restricts.map(({ id, why, what }) => (
                      <Typography key={`${id}:${why}`} component="li" variant="body2">
                        {`${id}: `}
                        <ServiceText text={t("review.restriction", { why })} message={what} />
                      </Typography>
                    ))}
                  </Box>
                </Section>
              )}
              {preview.release && <ReleasePart release={preview.release} />}
              {preview.pin !== undefined && (
                <Typography variant="body2">
                  {t(preview.pin ? "review.pins" : "review.unpins")}
                </Typography>
              )}
              {preview.feeds.length > 0 && (
                <Section title={t("review.feeds", { count: preview.feeds.length })}>
                  <Box>
                    {preview.feeds.map((feed) => (
                      <FeedPart
                        key={feed.id}
                        feed={feed}
                        open={preview.feeds.length <= MANY_FEEDS}
                        restored={body.change?.feeds?.[feed.id]?.retained === true}
                        onRestore={(restore) => setBody(withRestored(body, feed.id, restore))}
                      />
                    ))}
                  </Box>
                </Section>
              )}
              {preview.capacity && (
                <Section title={t("review.costs")}>
                  <ConditionsCosts capacity={preview.capacity} />
                </Section>
              )}
            </>
          )}
          {preview && !nothing && preview.blockers.length === 0 && !outcome && (
            <Section title={t("review.decide")}>
              {approved.length > 0 && (
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={given.terms}
                      onChange={(event) => accept({ terms: event.target.checked })}
                    />
                  }
                  label={t("review.acceptTerms", { count: approved.length })}
                />
              )}
              {code.length > 0 && (
                <Alert severity="warning">
                  <AlertTitle>
                    {t("review.code", { publisher: publisher ?? "—", count: code.length })}
                  </AlertTitle>
                  {t("review.codeNote")}
                  <Box component="ul" sx={{ m: 0, pl: 2.5, listStyle: "disc" }}>
                    {code.map(({ family, digest, platform }) => (
                      <Box component="li" key={digest} sx={{ overflowWrap: "anywhere" }}>
                        {platform ? `${family} (${platform}): ${digest}` : `${family}: ${digest}`}
                      </Box>
                    ))}
                  </Box>
                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={given.code}
                        onChange={(event) => accept({ code: event.target.checked })}
                      />
                    }
                    label={t("review.acceptCode", { publisher: publisher ?? "—" })}
                  />
                </Alert>
              )}
              <TextField
                required
                multiline
                label={t("reason")}
                helperText={t("reasonHelp")}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                slotProps={{ htmlInput: { maxLength: 1000 } }}
              />
            </Section>
          )}
          {error && (
            <Alert
              severity={uncertain ? "warning" : "error"}
              action={
                uncertain ? (
                  <Button color="inherit" size="small" onClick={() => void lookUp()}>
                    {t("review.lookUp")}
                  </Button>
                ) : undefined
              }
            >
              {uncertain ? t("review.uncertain") : error.text}
            </Alert>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={pending}>
          {outcome ? common("close") : common("cancel")}
        </Button>
        {outcome ? (
          <Button variant="contained" onClick={again}>
            {t("review.again")}
          </Button>
        ) : (
          <Button
            variant="contained"
            disabled={!ready || pending || query.isFetching}
            onClick={() => void apply()}
            startIcon={pending ? <CircularProgress size={16} color="inherit" /> : undefined}
          >
            {t(pending ? "review.applying" : "review.apply")}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}
