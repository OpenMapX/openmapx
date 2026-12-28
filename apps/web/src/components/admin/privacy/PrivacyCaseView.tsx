"use client";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import Accordion from "@mui/material/Accordion";
import AccordionDetails from "@mui/material/AccordionDetails";
import AccordionSummary from "@mui/material/AccordionSummary";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import Link from "@mui/material/Link";
import Paper from "@mui/material/Paper";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import * as sdk from "@openmapx/core/api-admin-sdk";
import type { PrivacyAdminDetail } from "@openmapx/core/api-contracts";
import { shortRequestId } from "@openmapx/core/privacy";
import NextLink from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { PRIVACY_CASE_SECTIONS, type PrivacyCaseSection } from "@/lib/admin/adminNavigationState";
import {
  type PrivacyAdminBinding,
  type PrivacyCaseClient,
  privacyResult,
  usePrivacyCaseClient,
} from "@/lib/admin/privacyAdmin";
import { PrivacyCaseDecisionForms } from "./PrivacyCaseDecisionForms";
import { PrivacyExportDownload } from "./PrivacyExportDownload";
import { PrivacyTaskActions } from "./PrivacyTaskActions";

/** Identity: a self-service request is proven by the fresh sign-in; an
 * assisted one needs the operator to record a manual check. */
function PrivacyIdentityVerification({
  detail,
  client,
}: {
  detail: PrivacyAdminDetail;
  client: PrivacyCaseClient;
}) {
  const t = useTranslations("privacyAdmin"),
    w = useTranslations("privacyAdmin.workflows");
  const [reason, setReason] = useState("");
  const method = detail.request.identityMethod;
  return (
    <Stack spacing={2}>
      <Typography>
        {method
          ? t("identityVerified", { methodLabel: t(`identityMethods.${method}`) })
          : t("unverified")}
      </Typography>
      {detail.capabilities.verifyIdentity && (
        <>
          <Typography variant="body2">{w("verifyIdentityHelp")}</Typography>
          <TextField
            label={w("reasonCode")}
            helperText={w("reasonRequired")}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            disabled={client.pending}
          />
          <Button
            variant="contained"
            disabled={client.pending || !reason}
            onClick={() =>
              void client.execute("identity-verification", (c, h) =>
                privacyResult(
                  sdk.verifyPrivacyAdminIdentity(
                    detail.request.id,
                    { version: detail.request.version, reasonCode: reason },
                    h,
                    { client: c },
                  ),
                ),
              )
            }
          >
            {t("verifyIdentity")}
          </Button>
        </>
      )}
    </Stack>
  );
}

export function PrivacyCaseView({
  detail,
  binding,
  section,
  onSectionChange,
  onRefresh,
}: {
  detail: PrivacyAdminDetail;
  binding: PrivacyAdminBinding;
  section: PrivacyCaseSection;
  onSectionChange: (value: PrivacyCaseSection) => void;
  onRefresh: () => void;
}) {
  const t = useTranslations("privacyAdmin"),
    w = useTranslations("privacyAdmin.workflows"),
    nav = useTranslations("adminNavigation");
  const format = useAdminFormat();
  const client = usePrivacyCaseClient(detail, binding);
  const [expanded, setExpanded] = useState<PrivacyCaseSection | null>(section),
    [prevSection, setPrevSection] = useState(section),
    [eventCount, setEventCount] = useState(100);
  if (prevSection !== section) {
    setPrevSection(section);
    setExpanded(section);
  }
  const { capabilities, request } = detail;
  const next = capabilities.verifyIdentity
    ? "identity"
    : capabilities.resolveTasks && detail.tasks.some((task) => task.status === "open")
      ? "tasks"
      : capabilities.export
        ? "export"
        : capabilities.caseDecision || capabilities.extendDeadline
          ? "decisions"
          : undefined;
  const exportReason = capabilities.reasons.export;
  return (
    <Paper variant="outlined" sx={{ p: { xs: 1.5, sm: 2 }, overflowWrap: "anywhere" }}>
      <Stack sx={{ gap: 2 }}>
        <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: "wrap", alignItems: "center" }}>
          <Typography component="h2" variant="subtitle1">
            {t("case", { id: shortRequestId(request.id) })}
          </Typography>
          <Typography variant="body2">{t("requestState", { state: request.status })}</Typography>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            v{request.version}
          </Typography>
          <Button size="small" onClick={onRefresh} sx={{ ml: "auto" }}>
            {t("refresh")}
          </Button>
        </Stack>
        <Typography variant="body2">
          {nav("privacyDue", {
            date: format.dateTime(request.dueAt, { timeZone: request.timeZone }),
          })}{" "}
          ({request.timeZone})
        </Typography>
        {request.userId && (
          <Link
            component={NextLink}
            href={`/admin/users/${encodeURIComponent(request.userId)}`}
            variant="body2"
            sx={{ alignSelf: "start" }}
          >
            {t("account", { id: request.userId })}
          </Link>
        )}
        {next && (
          <Button
            size="small"
            sx={{ alignSelf: "start" }}
            onClick={() => {
              setExpanded(next);
              onSectionChange(next);
              document.getElementById(`case-section-${next}`)?.focus();
            }}
          >
            {w("nextTask", { taskLabel: nav(`privacySections.${next}`) })}
          </Button>
        )}
        {client.errorCode && (
          <Alert severity="error">
            {client.errorCode === "REQUEST_VERSION_CONFLICT"
              ? w("versionConflict")
              : client.errorCode === "IDENTITY_REQUIRED"
                ? w("identityRequired")
                : t("actionFailed")}{" "}
            ({client.errorCode})
          </Alert>
        )}
        {Object.entries(detail.capabilities.reasons)
          .filter(([key]) => key !== "export")
          .map(([key, reason]) => (
            <Alert key={key} severity="info">
              {key === "case" && reason === "case-not-active"
                ? w("caseClosed")
                : `${key}: ${reason}`}
            </Alert>
          ))}
        <div>
          {PRIVACY_CASE_SECTIONS.map((value) => (
            <Accordion
              key={value}
              expanded={expanded === value}
              onChange={(_, open) => {
                setExpanded(open ? value : null);
                if (open) onSectionChange(value);
              }}
              disableGutters
              elevation={0}
              sx={{ borderTop: 1, borderColor: "divider", "&::before": { display: "none" } }}
            >
              <AccordionSummary
                expandIcon={<ExpandMoreIcon />}
                id={`case-section-${value}`}
                aria-controls={`case-content-${value}`}
              >
                <Stack component="span">
                  <Typography component="span" variant="subtitle1">
                    {nav(`privacySections.${value}`)}
                  </Typography>
                  {value === "export" && !capabilities.export && exportReason && (
                    <Typography variant="body2" component="span" sx={{ color: "text.secondary" }}>
                      {w("exportBlocked", { reason: exportReason.replaceAll("-", "_") })}
                    </Typography>
                  )}
                  {value === "tasks" && capabilities.resolveTasks && (
                    <Typography variant="body2" component="span" sx={{ color: "text.secondary" }}>
                      {w("openTasks", {
                        count: detail.tasks.filter((task) => task.status === "open").length,
                      })}
                    </Typography>
                  )}
                </Stack>
              </AccordionSummary>
              <AccordionDetails id={`case-content-${value}`}>
                {value === "identity" && (
                  <PrivacyIdentityVerification detail={detail} client={client} />
                )}
                {value === "tasks" && <PrivacyTaskActions detail={detail} client={client} />}
                {value === "decisions" && (
                  <PrivacyCaseDecisionForms detail={detail} client={client} />
                )}
                {value === "export" && expanded === value && (
                  <PrivacyExportDownload detail={detail} client={client} />
                )}
                {value === "events" && (
                  <Stack sx={{ gap: 1 }}>
                    {detail.events.slice(-eventCount).map((event) => (
                      <Typography
                        key={`${event.createdAt}-${event.eventType}-${event.actorKind}`}
                        variant="body2"
                      >
                        {event.createdAt}: {event.eventType}
                        {event.eventType === "status_changed" && event.payload?.to
                          ? ` ${event.payload.from ?? "?"} → ${event.payload.to}`
                          : ""}
                        , {event.actorKind} {event.payload?.reasonCode ?? ""}
                      </Typography>
                    ))}
                    {detail.events.length > eventCount && (
                      <Button onClick={() => setEventCount((n) => n + 100)}>
                        {nav("privacyOlderEvents")}
                      </Button>
                    )}
                  </Stack>
                )}
              </AccordionDetails>
            </Accordion>
          ))}
        </div>
      </Stack>
    </Paper>
  );
}
