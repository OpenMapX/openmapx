"use client";

import CloseIcon from "@mui/icons-material/Close";
import Drawer from "@mui/material/Drawer";
import IconButton from "@mui/material/IconButton";
import Link from "@mui/material/Link";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemText from "@mui/material/ListItemText";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { buildLicensingHtml, ROAD_CONDITION_BINDING_REASONS, safeHref } from "@openmapx/core";
import type {
  CoverageSourceDetail,
  CoverageSourceRow,
  RoadConditionOperationalMetrics,
  UsageAssessment,
} from "@openmapx/core/coverage";
import { useTranslations } from "next-intl";
import { AttributionText } from "@/components/ui/AttributionText";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { type CoverageRequestError, useCoverageSource } from "@/lib/admin/coverageHooks";
import { CompactAlert } from "../shared/CompactAlert";
import { CoverageStatus } from "./CoverageStatus";
import { useSnapshotExpiryHandler } from "./useSnapshotExpiryHandler";

export function SourceEvidenceDrawer({
  source,
  sourceKey,
  regionId,
  snapshotId,
  assessment,
  onClose,
  onSnapshotExpired,
}: {
  source: CoverageSourceRow | null;
  sourceKey?: string;
  regionId: string;
  snapshotId?: string;
  assessment: UsageAssessment;
  onClose: () => void;
  onSnapshotExpired?: () => void;
}) {
  const t = useTranslations("adminCoverage");
  const key = source?.key ?? sourceKey ?? "";
  const query = useCoverageSource(key ? { key, regionId, snapshotId, assessment } : null);
  const data = query.data;
  const displayedSource = data?.source ?? source;
  const snapshotExpired =
    query.isError && (query.error as CoverageRequestError).code === "SNAPSHOT_EXPIRED";

  useSnapshotExpiryHandler(snapshotExpired, onSnapshotExpired ?? onClose);
  return (
    <Drawer
      anchor="right"
      open={Boolean(key)}
      onClose={onClose}
      ModalProps={{ keepMounted: true }}
      slotProps={{
        paper: {
          "aria-labelledby": "coverage-source-drawer-title",
          sx: { width: { xs: "100%", sm: 480 }, maxWidth: "100vw" },
        },
      }}
    >
      <Stack sx={{ height: "100%", overflowY: "auto", p: 2, gap: 2 }}>
        <Stack direction="row" sx={{ alignItems: "flex-start", gap: 1 }}>
          <Stack sx={{ minWidth: 0, flex: 1, gap: 0.25 }}>
            <Typography id="coverage-source-drawer-title" component="h2" variant="h6">
              {displayedSource?.name ?? t("sourceDrawer.title")}
            </Typography>
            {displayedSource && (
              <Typography
                variant="caption"
                sx={{ color: "text.secondary", overflowWrap: "anywhere" }}
              >
                {displayedSource.key}
              </Typography>
            )}
          </Stack>
          <IconButton onClick={onClose} aria-label={t("common.close")} autoFocus>
            <CloseIcon />
          </IconButton>
        </Stack>

        {query.isLoading && (
          <Typography sx={{ color: "text.secondary" }}>{t("common.loading")}</Typography>
        )}
        {query.isError && (
          <CompactAlert severity="error">
            {snapshotExpired ? t("snapshot.expired") : t("sourceDrawer.loadError")}
          </CompactAlert>
        )}
        {data && <SourceEvidenceBody data={data} assessment={assessment} />}
      </Stack>
    </Drawer>
  );
}

function SourceEvidenceBody({
  data,
  assessment,
}: {
  data: CoverageSourceDetail;
  assessment: UsageAssessment;
}) {
  const t = useTranslations("adminCoverage");
  const format = useAdminFormat();
  const source = data.source;
  const countOrUnknown = (value: number | null | undefined) =>
    value == null ? t("common.unknown") : format.number(value);
  return (
    <Stack spacing={2}>
      {data.warnings.length > 0 && (
        <CompactAlert severity="warning">
          {data.warnings.map((warning) => t(`reason.${warning}`)).join("; ")}
        </CompactAlert>
      )}

      <Section title={t("sourceDrawer.identity")}>
        <Detail
          label={t("sourceDrawer.owner")}
          value={t("sourceDrawer.ownerValue", { kind: source.owner.kind, id: source.owner.id })}
        />
        <Detail label={t("sourceDrawer.sourceId")} value={source.sourceId} />
        <Detail label={t("sourceDrawer.domain")} value={t(`domain.${source.domain}`)} />
        <Detail label={t("sourceDrawer.stream")} value={source.stream} />
        <Detail label={t("sourceDrawer.evidenceKey")} value={source.key} />
        <Detail
          label={t("sourceDrawer.consumer")}
          value={data.evidence.consumerInstance ?? t("common.unknown")}
        />
        <Detail
          label={t("sourceDrawer.activeVersion")}
          value={data.evidence.publication.version ?? t("common.unknown")}
        />
      </Section>

      <Section title={t("sourceDrawer.coverage")}>
        <Detail
          label={t("sourceDrawer.presence")}
          value={<CoverageStatus status={source.presence} />}
        />
        <Detail
          label={t("sourceDrawer.regionRelation")}
          value={
            <CoverageStatus
              status={source.region.relation}
              label={t(`relation.${source.region.relation}`)}
            />
          }
        />
        <Detail label={t("sourceDrawer.regionBasis")} value={t(`basis.${source.region.basis}`)} />
        <Detail
          label={t("sourceDrawer.regions")}
          value={
            source.region.keys.length > 0
              ? source.region.keys.join(", ")
              : t("sources.regionUnknown")
          }
        />
        {source.region.bounds && (
          <Detail label={t("sourceDrawer.bounds")} value={source.region.bounds.join(", ")} />
        )}
        {data.evidence.count && (
          <>
            <Detail
              label={t("sourceDrawer.count")}
              value={format.number(data.evidence.count.value)}
            />
            {/* The unit and what is counted are written by the evidence producer. */}
            <Detail label={t("sourceDrawer.countUnit")} value={data.evidence.count.unit} />
            <Detail label={t("sourceDrawer.countScope")} value={data.evidence.count.scope} />
          </>
        )}
      </Section>

      {data.evidence.roadConditions && (
        <Section title={t("roadConditions.title")}>
          <Detail
            label={t("roadConditions.status")}
            value={t("roadConditions.statusText", { status: data.evidence.roadConditions.status })}
          />
          <Detail
            label={t("roadConditions.changed")}
            value={countOrUnknown(data.evidence.roadConditions.changedCount)}
          />
          <Detail
            label={t("roadConditions.rejected")}
            value={countOrUnknown(data.evidence.roadConditions.rejectedCount)}
          />
          <Detail
            label={t("roadConditions.failures")}
            value={countOrUnknown(data.evidence.roadConditions.consecutiveFailures)}
          />
          <Detail
            label={t("roadConditions.graph")}
            value={t(`roadConditions.graphStatus.${data.evidence.roadConditions.graph.status}`)}
          />
          <Detail
            label={t("roadConditions.generation")}
            value={data.evidence.roadConditions.graph.generation ?? t("common.unknown")}
          />
          {(
            [
              "exact",
              "likely",
              "ambiguous",
              "unresolved",
              "noCoverage",
              "unattempted",
              "obsolete",
              "notApplicable",
            ] as const
          ).map((bucket) => (
            <Detail
              key={bucket}
              label={t(`roadConditions.binding.${bucket}`)}
              value={String(
                data.evidence.roadConditions?.bindingCounts?.[bucket] ?? t("common.unknown"),
              )}
            />
          ))}
          {data.evidence.roadConditions.bindingReasons && (
            <BindingReasons reasons={data.evidence.roadConditions.bindingReasons} />
          )}
          {data.evidence.roadConditions.action && (
            <CompactAlert severity="info">
              {/* A provider may also write its own recommendation, which is shown as it is. */}
              {t("roadConditions.actionText", { action: data.evidence.roadConditions.action })}
            </CompactAlert>
          )}
        </Section>
      )}

      <Section title={t("sourceDrawer.timeline")}>
        <Detail
          label={t("sourceDrawer.freshness")}
          value={
            <CoverageStatus status={data.evidence.freshness} reasons={data.evidence.reasons} />
          }
        />
        <Detail
          label={t("sourceDrawer.lastAttempt")}
          value={`${format.timestamp(source.lastAttemptAt)}, ${t(`attempt.${source.latestAttempt.outcome}`)}`}
        />
        <Detail
          label={t("sourceDrawer.lastCheck")}
          value={format.timestamp(source.lastSuccessfulCheckAt)}
        />
        <Detail
          label={t("sourceDrawer.lastPublished")}
          value={format.timestamp(source.lastPublishedAt)}
        />
        <Detail
          label={t("sourceDrawer.upstreamAsOf")}
          value={format.timestamp(source.upstreamAsOf)}
        />
        <Detail label={t("sourceDrawer.expiresAt")} value={format.timestamp(source.expiresAt)} />
        <Detail
          label={t("sourceDrawer.policy")}
          value={`${data.evidence.policy.basis}, ${data.evidence.policy.provenance}`}
        />
      </Section>

      {data.runtime && (
        <Section title={t("capabilities.runtime")}>
          <Detail
            label={t("sources.state")}
            value={<CoverageStatus status={data.runtime.status} />}
          />
          <Detail
            label={t("sourceDrawer.lastCheck")}
            value={format.timestamp(data.runtime.observedAt)}
          />
          <Detail
            label={t("sourceDrawer.expiresAt")}
            value={format.timestamp(data.runtime.validUntil)}
          />
        </Section>
      )}
      <Section title={t("sourceDrawer.failures")}>
        <Detail
          label={t("sourceDrawer.latestOutcome")}
          value={<CoverageStatus status={source.latestAttempt.outcome} />}
        />
        <Detail
          label={t("sourceDrawer.message")}
          value={
            source.latestAttempt.message
              ? t("roadConditions.actionText", { action: source.latestAttempt.message })
              : t("common.none")
          }
        />
        {source.latestAttempt.job && (
          <Detail
            label={t("sourceDrawer.job")}
            value={`${source.latestAttempt.job.system}: ${source.latestAttempt.job.id}`}
          />
        )}
        <List dense disablePadding>
          {data.recentAttempts.map((attempt) => (
            <ListItem key={`${attempt.key}:${attempt.at ?? "none"}`} disableGutters>
              <ListItemText
                primary={`${format.timestamp(attempt.at)}: ${t(`attempt.${attempt.outcome}`)}`}
                secondary={
                  attempt.message && t("roadConditions.actionText", { action: attempt.message })
                }
              />
            </ListItem>
          ))}
        </List>
      </Section>

      <Section title={t("sourceDrawer.rights")}>
        <Detail
          label={t(`assessment.${assessment}`)}
          value={
            source.rights.status === "not-applicable"
              ? t("common.notApplicable")
              : t(`rightsStatus.${source.rights.status}`)
          }
        />
        {data.rights.length === 0 && (
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            {t("rights.missing")}
          </Typography>
        )}
        {data.rights.map((right) => (
          <Stack
            key={right.key}
            spacing={0.5}
            sx={{ borderTop: "1px solid", borderColor: "divider", pt: 1 }}
          >
            <Typography variant="body2" sx={{ fontWeight: 650 }}>
              {right.name ?? right.sourceId}
            </Typography>
            <Detail label={t("rights.commercial")} value={t(`permission.${right.commercialUse}`)} />
            <Detail
              label={t("rights.sourceData")}
              value={t(`permission.${right.redistribution.sourceData}`)}
            />
            <Detail
              label={t("rights.derivedData")}
              value={t(`permission.${right.redistribution.derivedData}`)}
            />
            {right.licensing && (
              <AttributionText
                html={buildLicensingHtml(right.licensing, {
                  includeSoftware: true,
                  fullNames: true,
                })}
              />
            )}
            {right.attribution && (
              <Detail label={t("rights.attribution")} value={right.attribution} />
            )}
            <Detail
              label={t("rights.conditions")}
              value={
                right.usageConditions.length > 0
                  ? right.usageConditions.join(", ")
                  : t("common.none")
              }
            />
            <Detail
              label={t("rights.reviewedAt")}
              value={right.reviewedAt ? format.timestamp(right.reviewedAt) : t("common.unknown")}
            />
            <Detail
              label={t("rights.origin")}
              value={right.evidenceOrigin ?? t("common.unknown")}
            />
            <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
              {right.termsUrl && (
                <Link href={safeHref(right.termsUrl)} target="_blank" rel="noreferrer">
                  {t("rights.terms")}
                </Link>
              )}
            </Stack>
          </Stack>
        ))}
      </Section>

      {source.correctiveLinks.length > 0 && (
        <Section title={t("sourceDrawer.actions")}>
          <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
            {source.correctiveLinks.map((link) => (
              <Link key={link.href} href={safeHref(link.href)}>
                {link.label}
              </Link>
            ))}
          </Stack>
        </Section>
      )}
    </Stack>
  );
}

const KNOWN_BINDING_REASONS = new Set<string>(ROAD_CONDITION_BINDING_REASONS);
const KNOWN_BINDING_STATUSES = new Set([
  "exact",
  "likely",
  "ambiguous",
  "unresolved",
  "no_coverage",
  "not_applicable",
  "unattempted",
  "obsolete",
  "invalid",
]);

/** A machine code read as words: "some_new_reason" → "Some new reason". */
function humanizeCode(code: string): string {
  const words = code.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A sentence's first letter in upper case, for a label phrased to follow a colon. */
function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Why the feed's current bindings were not bound or kept off routing: one
 * row per status and reason with the situations and effects it counts. A
 * reason or status this version does not know reads as its words.
 */
function BindingReasons({
  reasons,
}: {
  reasons: NonNullable<RoadConditionOperationalMetrics["bindingReasons"]>;
}) {
  const t = useTranslations("adminCoverage");
  const road = useTranslations("roadConditions");
  return (
    <Stack spacing={0.5}>
      <Typography variant="caption" sx={{ color: "text.secondary" }}>
        {t("roadConditions.bindingReasons")}
      </Typography>
      {reasons.length === 0 ? (
        <Typography variant="body2">{t("roadConditions.noBindingReasons")}</Typography>
      ) : (
        reasons.map(({ status, reason, situations, effects }) => (
          <Detail
            key={`${status}:${reason}`}
            label={
              KNOWN_BINDING_STATUSES.has(status) ? road(`binding.${status}`) : humanizeCode(status)
            }
            value={`${
              KNOWN_BINDING_REASONS.has(reason)
                ? sentenceCase(road(`bindingReason.${reason}`))
                : humanizeCode(reason)
            }: ${t("roadConditions.reasonCounts", { situations, effects })}`}
          />
        ))
      )}
    </Stack>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Stack component="section" spacing={0.75}>
      <Typography component="h3" variant="subtitle2">
        {title}
      </Typography>
      {children}
    </Stack>
  );
}

function Detail({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <Stack direction="row" spacing={1} sx={{ alignItems: "baseline" }}>
      <Typography variant="caption" sx={{ color: "text.secondary", minWidth: 125, flexShrink: 0 }}>
        {label}
      </Typography>
      <Typography component="div" variant="body2" sx={{ overflowWrap: "anywhere" }}>
        {value}
      </Typography>
    </Stack>
  );
}
