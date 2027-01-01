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
import { applyConditionsChange, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import type {
  ConditionsDecision,
  ConditionsPreview,
  ConditionsPreviewBody,
} from "@openmapx/core/api-contracts";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ReactNode, useId, useState } from "react";
import Dialog from "@/components/ui/Dialog";
import { DialogHeader } from "@/components/ui/DialogHeader";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import {
  conditionsErrorCode,
  type LostAnswer,
  useConditionsAction,
  useConditionsAdmin,
  useConditionsError,
} from "@/lib/admin/conditionsAdmin";
import { useAdminToast } from "../shared/AdminToast";
import { ErrorState } from "../shared/ErrorState";
import { MetaRow } from "../shared/MetaRow";
import { ConditionsCosts, CostReasons } from "./ConditionsCosts";
import { ConditionsTermChanges, ConditionsTerms } from "./ConditionsTerms";
import { type Blocker, decisionBlockers } from "./conditionsDecision";
import { HeldUses } from "./HeldUses";
import { LostAnswerAlert } from "./LostAnswer";
import { ServiceText } from "./ServiceText";
import { StoredDifferences } from "./StoredDifferences";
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

function IntervalCoverage({ interval }: { interval: NonNullable<FeedPreview["interval"]> }) {
  const t = useTranslations("adminConditions");
  const format = useAdminFormat();
  const { interval: duration } = useAmounts();
  return (
    <>
      {interval.gapSec ? (
        <Alert severity="warning">{t("review.gap", { gap: duration(interval.gapSec) })}</Alert>
      ) : null}
      {interval.coverage?.map(({ part, until, requestFrom, expired, gapSec }) => (
        <Stack key={part} sx={{ gap: 0.5 }}>
          <MetaRow
            label={t("review.part", { part })}
            value={
              <Stack>
                <Typography
                  variant="body2"
                  sx={{ color: expired ? "warning.main" : "text.primary" }}
                >
                  {until
                    ? expired
                      ? t("review.expired", { time: format.timestamp(until) })
                      : t("review.until", { time: format.timestamp(until) })
                    : t("review.noDeadline")}
                </Typography>
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {requestFrom
                    ? t("review.requestFrom", { time: format.timestamp(requestFrom) })
                    : t("review.noStart")}
                </Typography>
              </Stack>
            }
          />
          {gapSec ? (
            <Alert severity="warning">{t("review.coverageGap", { gap: duration(gapSec) })}</Alert>
          ) : null}
        </Stack>
      ))}
      {interval.coverage?.length ? (
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("review.timingNote")}
        </Typography>
      ) : null}
    </>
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
  const { outputs, interval, held, credentials, state_version: version } = feed;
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
          {feed.state === "received" ? (
            <MetaRow label={t("feeds.standing")} value={t("state", { state: feed.state })} />
          ) : (
            <MetaRow label={t("polledBy")} value={t("role", { role: feed.role })} />
          )}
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
          {interval && <IntervalCoverage interval={interval} />}
          {outputs && (
            <>
              <MetaRow label={t("review.keeps")} value={parts(outputs.kept)} />
              <MetaRow label={t("review.adds")} value={parts(outputs.adds)} />
              {outputs.removes.length > 0 && (
                <Alert severity="warning">
                  {outputs.stored
                    ? t("review.removes", { outputs: parts(outputs.removes), ...outputs.stored })
                    : t("review.removesUncounted", { outputs: parts(outputs.removes) })}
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
          {!!feed.sends?.length && (
            <MetaRow
              label={t("review.sends")}
              value={
                <Stack>
                  {feed.sends.map(({ account, hosts }) => (
                    <Typography key={account} variant="body2" sx={{ overflowWrap: "anywhere" }}>
                      {t("review.sent", { account, hosts: list(hosts) })}
                    </Typography>
                  ))}
                </Stack>
              }
            />
          )}
          {credentials && (
            <Alert severity="info">
              {t("gap", { reason: credentials.reason, names: list(credentials.names) })}
            </Alert>
          )}
          {version && version.kept !== version.writes && (
            <MetaRow
              label={t("review.state")}
              value={t("review.fromTo", {
                from: t("revision", { revision: String(version.kept) }),
                to: t("revision", { revision: String(version.writes) }),
              })}
            />
          )}
          {held && (
            <HeldUses held={held} impact={feed.retained}>
              {(feed.actions.includes("wait") || feed.actions.includes("approve")) && (
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={restored}
                      onChange={(event) => onRestore(event.target.checked)}
                    />
                  }
                  label={t("review.restore")}
                />
              )}
            </HeldUses>
          )}
          {feed.description && <ConditionsTerms description={feed.description} />}
        </Stack>
      </AccordionDetails>
    </Accordion>
  );
}

/**
 * The same request with the stored records of a feed covered by its approval,
 * or not. Whatever else it asks for, a file or a preset too, stays as it is.
 */
function withRetained(
  { retained: _retained, ...body }: ConditionsPreviewBody,
  id: string,
  covered: boolean,
): ConditionsPreviewBody {
  return covered ? { ...body, retained: [id] } : body;
}

/** The servers accepted for each account, whichever feeds send it there. */
function hostsByAccount(
  sent: readonly { account: string; hosts: readonly string[] }[],
): Record<string, string[]> {
  const hosts = new Map<string, Set<string>>();
  for (const { account, hosts: more } of sent)
    hosts.set(account, new Set([...(hosts.get(account) ?? []), ...more]));
  return Object.fromEntries([...hosts].map(([account, all]) => [account, [...all].sort()]));
}

const MANY_FEEDS = 3;
/** The blocker of a change whose rest was being tried when the service was asked. */
const _UNDECIDED = "undecided";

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
  /** With the apply whose outcome is still unknown, if there is one. */
  onClose: (lost: LostAnswer | null) => void;
}) {
  const t = useTranslations("adminConditions");
  const common = useTranslations("common");
  const errorText = useConditionsError();
  const showToast = useAdminToast();
  const { queries } = useConditionsAdmin();
  const { admin, pending, error, reset, lost, open, run, lookUp } = useConditionsAction();
  const [body, setBody] = useState(initial);
  const [attempt, setAttempt] = useState(0);
  const [reason, setReason] = useState("");
  const costDetails = useId();
  const hostDetails = useId();
  // Capacity can change without changing the digest. Consent belongs to this response only.
  const [accepted, setAccepted] = useState<{
    preview: ConditionsPreview;
    terms: boolean;
    code: boolean;
    uncertainCost: boolean;
    elsewhere: boolean;
  } | null>(null);
  const [stale, setStale] = useState(false);
  const [outcome, setOutcome] = useState<ConditionsDecision | null>(null);
  // What was read stays in sight until the next one is here. Only that one can be applied.
  const query = useQuery({
    ...queries.preview(body, attempt),
    placeholderData: keepPreviousData,
  });
  const preview = query.data;
  const settled = query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle";

  const given =
    accepted && accepted.preview === preview && settled
      ? accepted
      : { terms: false, code: false, uncertainCost: false, elsewhere: false };
  const accept = (part: Partial<typeof given>) =>
    preview && settled && setAccepted({ ...given, ...part, preview });
  const uncertain = preview?.capacity?.uncertain ?? [];
  const approved = preview?.feeds.filter((feed) => feed.actions.includes("approve")) ?? [];
  const elsewhere = approved.flatMap(({ id, sends = [] }) =>
    sends.flatMap(({ account, elsewhere: hosts = [] }) =>
      hosts.length > 0 ? [{ id, account, hosts }] : [],
    ),
  );
  const code = preview?.release?.code ?? [];
  const publisher = preview?.release?.to.publisher;
  const nothing = preview?.unchanged === true;
  const retained = body.retained?.[0];
  const impactReady =
    !retained ||
    approved.some(
      (feed) =>
        feed.id === retained && feed.held && feed.retained && feed.review?.endsWith("+retained"),
    );
  const canDecide = preview && !nothing && preview.blockers.length === 0 && !outcome && !open;
  const ready =
    canDecide &&
    impactReady &&
    settled &&
    (uncertain.length === 0 || given.uncertainCost) &&
    (elsewhere.length === 0 || given.elsewhere) &&
    reason.trim().length > 0 &&
    (approved.length === 0 || given.terms) &&
    (code.length === 0 || given.code);

  const again = () => {
    setAttempt((value) => value + 1);
    setOutcome(null);
    reset();
  };
  const settle = (decision: ConditionsDecision) => {
    if (decision.outcome === "committed") {
      showToast(t("review.applied", { revision: String(decision.revision ?? "") }));
      onClose(null);
    } else setOutcome(decision);
  };
  const apply = async () => {
    if (!preview || !ready) return;
    setStale(false);
    const decision = await run(async (request) => {
      try {
        return unwrapAdminResponse(
          await applyConditionsChange(
            {
              ...body,
              expected: { revision: preview.revision, digest: preview.digest },
              ...(code.length > 0 && publisher
                ? { code: { publisher, digests: code.map(({ digest }) => digest) } }
                : {}),
              ...(given.uncertainCost ? { uncertainCost: true } : {}),
              ...(given.elsewhere ? { credentialHosts: hostsByAccount(elsewhere) } : {}),
              reason: reason.trim(),
              request,
            },
            admin.write,
          ),
        );
      } catch (thrown) {
        if (conditionsErrorCode(thrown) !== "CONDITIONS_STALE") throw thrown;
        // Show what it comes to now. Nothing of the old preview was applied.
        setStale(true);
        if (retained) setBody(withRetained(body, retained, false));
        setAccepted(null);
        setAttempt((value) => value + 1);
        return undefined;
      }
    });
    if (decision) settle(decision);
  };
  const close = () => onClose(lost);
  const refused = outcome ? decisionBlockers(outcome) : [];
  return (
    <Dialog open onClose={close} busy={pending} maxWidth="md" fullWidth scroll="paper">
      <DialogHeader title={title} onClose={close} closeDisabled={pending} />
      <DialogContent dividers>
        <Stack sx={{ gap: 2.5 }}>
          <Box role="status" sx={{ "&:empty": { mb: -2.5 } }}>
            {!impactReady && settled && retained && (
              <Alert
                severity="warning"
                action={
                  <Button onClick={() => setBody(withRetained(body, retained, false))}>
                    {t("review.dropStored")}
                  </Button>
                }
              >
                {t("review.heldUncounted")}
              </Alert>
            )}
            {stale && preview && settled && <Alert severity="warning">{t("review.stale")}</Alert>}
          </Box>
          {outcome && (
            <Alert severity={outcome.outcome === "restricted" ? "warning" : "error"}>
              {t("review.outcome", {
                outcome: outcome.outcome,
                revision: String(outcome.revision ?? ""),
              })}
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
              {preview.differences.length > 0 && (
                <Section title={t("stored.title")}>
                  <StoredDifferences preview={preview} />
                </Section>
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
                        restored={body.retained?.includes(feed.id) === true}
                        onRestore={(covered) => {
                          setAccepted(null);
                          setBody(withRetained(body, feed.id, covered));
                        }}
                      />
                    ))}
                  </Box>
                </Section>
              )}
              {(["primary", "heavy"] as const).map((role) =>
                preview.preflight[role].length > 0 ? (
                  <Typography key={role} variant="body2">
                    {t("review.preflight", { role, importers: preview.preflight[role].join(", ") })}
                  </Typography>
                ) : null,
              )}
              {preview.capacity && (
                <Section title={t("review.costs")}>
                  <ConditionsCosts capacity={preview.capacity} />
                  {!canDecide && uncertain.length > 0 && <CostReasons reasons={uncertain} />}
                </Section>
              )}
            </>
          )}
          {canDecide && (
            <Section title={t("review.decide")}>
              {approved.length > 0 && (
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={given.terms}
                      disabled={!settled || pending}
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
                        disabled={!settled || pending}
                        onChange={(event) => accept({ code: event.target.checked })}
                      />
                    }
                    label={t("review.acceptCode", { publisher: publisher ?? "—" })}
                  />
                </Alert>
              )}
              {elsewhere.length > 0 && (
                <Alert severity="warning">
                  <AlertTitle>{t("review.elsewhere")}</AlertTitle>
                  <div id={hostDetails}>
                    {t("review.elsewhereNote")}
                    <Box component="ul" sx={{ m: 0, pl: 2.5, listStyle: "disc" }}>
                      {elsewhere.map(({ id, account, hosts }) => (
                        <Box
                          component="li"
                          key={`${id}:${account}`}
                          sx={{ overflowWrap: "anywhere" }}
                        >
                          {t("review.elsewhereFeed", {
                            feed: id,
                            account,
                            hosts: hosts.join(", "),
                          })}
                        </Box>
                      ))}
                    </Box>
                  </div>
                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={given.elsewhere}
                        disabled={!settled || pending}
                        onChange={(event) => accept({ elsewhere: event.target.checked })}
                        slotProps={{ input: { "aria-describedby": hostDetails } }}
                      />
                    }
                    label={t("review.acceptElsewhere")}
                  />
                </Alert>
              )}
              {uncertain.length > 0 && (
                <Alert severity="warning">
                  <AlertTitle>{t("review.uncertain")}</AlertTitle>
                  <div id={costDetails}>
                    <CostReasons reasons={uncertain} />
                    {t("review.costNote")}
                  </div>
                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={given.uncertainCost}
                        disabled={!settled || pending}
                        onChange={(event) => accept({ uncertainCost: event.target.checked })}
                        slotProps={{ input: { "aria-describedby": costDetails } }}
                      />
                    }
                    label={t("review.acceptCost")}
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
          {lost ? (
            <LostAnswerAlert
              lost={lost}
              pending={pending}
              failed={error !== null}
              onLookUp={() => void lookUp(settle)}
            />
          ) : (
            error && <Alert severity="error">{error}</Alert>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={pending}>
          {common(outcome || open ? "close" : "cancel")}
        </Button>
        {outcome ? (
          <Button variant="contained" onClick={again}>
            {t("review.again")}
          </Button>
        ) : (
          <Button
            variant="contained"
            disabled={!ready || pending || open}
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
