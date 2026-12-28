"use client";

import ErrorOutlineIcon from "@mui/icons-material/ErrorOutlined";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Collapse from "@mui/material/Collapse";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { safeHref } from "@openmapx/core";
import type { AttentionItem } from "@openmapx/core/api-contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useId, useRef, useState } from "react";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { useStoredTranslation } from "@/lib/admin/useStoredTranslation";
import { CompactAlert } from "../shared/CompactAlert";
import { useJobTypeLabel } from "../shared/jobTypeLabel";
import { useAcknowledgeAttention } from "./useAttention";
import { type PendingAttentionAck, useAttentionFocus } from "./useAttentionFocus";

function actionKey(href: string, code: string) {
  if (code === "safe-mode" && href === "/admin/integrations") return "safeMode";
  if (href === "/admin/system/backups") return "backups";
  if (href === "/admin/system/updates") return "updates";
  if (href === "/admin/extensions") return "extensions";
  if (href.startsWith("/admin/privacy?")) return "privacy";
  if (href.startsWith("/admin/system/services/")) return "service";
  if (href === "/admin/system/services") return "services";
  if (href === "/admin/system/health") return "health";
  if (href === "/admin/system/deployment") return "deployment";
  if (href === "/admin/settings/notifications") return "settings";
  if (href.startsWith("/admin/privacy-setup")) return "privacySetup";
  if (href === "/admin/activity?tab=jobs&source=integration-task") return "runs";
  if (href.startsWith("/admin/activity?tab=jobs")) return "job";
  if (href === "/admin/integrations" || href.startsWith("/admin/integrations/"))
    return "integration";
  return null;
}

function AttentionRow({
  item,
  onNavigate,
  onAcknowledge,
  onAcknowledgeFailed,
}: {
  item: AttentionItem;
  onNavigate?: () => void;
  onAcknowledge?: (key: string) => void;
  onAcknowledgeFailed?: (key: string) => void;
}) {
  const t = useTranslations("adminOverview");
  const translate = useStoredTranslation();
  const source = item.source === "safe-mode" ? "safeMode" : item.source;
  const jobTypeLabel = useJobTypeLabel();
  const params =
    typeof item.params?.type === "string"
      ? { ...item.params, typeLabel: jobTypeLabel(item.params.type) }
      : item.params;
  const title =
    (item.code && translate(`adminOverview.attentionTitles.${item.code}`, params)) || item.title;
  const action = item.code && item.action && actionKey(item.action.href, item.code);
  const detail =
    item.code === "job-recovery-required"
      ? t(item.params?.source === "data-manager" ? "dataRecoveryDetail" : "recoveryDetail")
      : item.code === "host-status-stale" && item.params?.errorClass
        ? t("lastHostStatusError", { errorClass: item.params.errorClass })
        : item.detail;
  const format = useAdminFormat();
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const acknowledge = useAcknowledgeAttention();
  const severity = item.severity === "critical" ? "error" : item.severity;
  const Icon =
    item.severity === "critical"
      ? ErrorOutlineIcon
      : item.severity === "warning"
        ? WarningAmberIcon
        : InfoOutlinedIcon;
  const href = safeHref(item.action?.href);
  return (
    <Box
      component="li"
      data-attention-key={item.key}
      tabIndex={-1}
      sx={{
        listStyle: "none",
        "& + li": { borderTop: "1px solid", borderColor: "divider" },
        py: 1.25,
        minWidth: 0,
      }}
    >
      <Stack direction="row" sx={{ gap: 1, alignItems: "flex-start" }}>
        <Icon
          color={severity}
          fontSize="small"
          titleAccess={t("attentionSeverity", { severity: item.severity })}
          sx={{ flexShrink: 0 }}
        />
        <Stack
          direction="row"
          sx={{ flex: 1, minWidth: 0, gap: 0.75, flexWrap: "wrap", alignItems: "center" }}
        >
          <Box sx={{ flex: "1 1 22rem", minWidth: 0 }}>
            {item.detail ? (
              <Button
                color="inherit"
                onClick={() => setExpanded(!expanded)}
                aria-expanded={expanded}
                aria-controls={expanded ? detailId : undefined}
                endIcon={
                  <ExpandMoreIcon sx={{ transform: expanded ? "rotate(180deg)" : undefined }} />
                }
                sx={{
                  p: 0,
                  minHeight: 28,
                  "@media (pointer: coarse)": { minHeight: 44 },
                  maxWidth: "100%",
                  fontWeight: 600,
                  lineHeight: 1.5,
                  textAlign: "left",
                  justifyContent: "flex-start",
                  minWidth: 0,
                  overflowWrap: "anywhere",
                }}
              >
                {title}
              </Button>
            ) : (
              <Typography variant="body2" sx={{ fontWeight: 600, overflowWrap: "anywhere" }}>
                {title}
              </Typography>
            )}
            <Typography
              variant="caption"
              component="div"
              sx={{ color: "text.secondary", overflowWrap: "anywhere" }}
            >
              {t("attentionSource", { source })}
              {", "}
              <Box
                component="time"
                dateTime={item.raisedAt}
                title={format.timestamp(item.raisedAt)}
              >
                {t("attentionRaised", { time: format.relative(item.raisedAt) })}
              </Box>
            </Typography>
            {item.detail && (
              <Collapse in={expanded} unmountOnExit>
                <Typography
                  id={detailId}
                  variant="body2"
                  sx={{ mt: 1, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                >
                  {detail}
                  {item.code === "extension-incompatible" && <> {t("restartServeOnly")}</>}
                </Typography>
              </Collapse>
            )}
          </Box>
          <Stack
            direction="row"
            sx={{ gap: 0.5, minWidth: 0, flexWrap: "wrap", alignItems: "center" }}
          >
            {item.action && href && (
              <Button
                component={Link}
                href={safeHref(item.action.href)}
                size="small"
                variant="text"
                onClick={onNavigate}
                sx={{ overflowWrap: "anywhere", maxWidth: "100%" }}
              >
                {action ? t(`attentionActions.${action}`) : item.action.label}
              </Button>
            )}
            {item.acknowledgedAt ? (
              <Typography variant="caption" sx={{ color: "text.secondary" }}>
                {item.severity === "critical" && <strong>{t("stillActive")}. </strong>}
                {t("attentionAcknowledgedAt", { time: format.timestamp(item.acknowledgedAt) })}
              </Typography>
            ) : (
              <Button
                size="small"
                color="inherit"
                aria-label={t("attentionAcknowledgeItem", { title })}
                onClick={() => {
                  onAcknowledge?.(item.key);
                  acknowledge.mutate(item.key, {
                    onError: () => onAcknowledgeFailed?.(item.key),
                  });
                }}
                disabled={acknowledge.isPending}
              >
                {t(acknowledge.isPending ? "attentionAcknowledging" : "attentionAcknowledge")}
              </Button>
            )}
          </Stack>
          {acknowledge.isError && (
            <CompactAlert severity="error" sx={{ width: "100%" }}>
              {t("attentionAcknowledgeFailed")}
            </CompactAlert>
          )}
        </Stack>
      </Stack>
    </Box>
  );
}

export function AttentionList({
  items,
  onNavigate,
}: {
  items: readonly AttentionItem[];
  onNavigate?: () => void;
}) {
  const t = useTranslations("adminOverview");
  const [showAcknowledged, setShowAcknowledged] = useState(false);
  const acknowledgedId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  // The waiting row whose Acknowledge button was pressed, and its position.
  const acknowledging = useRef<PendingAttentionAck | null>(null);
  const critical = items.filter(
    (item) =>
      item.severity === "critical" &&
      (item.acknowledgedAt === null || item.clearance === "condition"),
  );
  const warnings = items.filter(
    (item) => item.severity === "warning" && item.acknowledgedAt === null,
  );
  const notices = items.filter((item) => item.severity === "info" && item.acknowledgedAt === null);
  const waiting = [
    ...critical.filter((item) => item.acknowledgedAt === null),
    ...warnings,
    ...notices,
  ];
  const acknowledged = items.filter(
    (item) =>
      item.severity !== "critical" &&
      item.acknowledgedAt !== null &&
      item.clearance === "condition",
  );
  const waitingKeys = waiting.map((item) => item.key).join("\n");

  useAttentionFocus(listRef, acknowledging, waitingKeys);

  const rows = (entries: readonly AttentionItem[]) => (
    <Stack component="ul" sx={{ m: 0, p: 0, minWidth: 0 }}>
      {entries.map((item) => (
        <AttentionRow
          key={item.key}
          item={item}
          onNavigate={onNavigate}
          onAcknowledge={(key) => {
            acknowledging.current = {
              key,
              index: waiting.findIndex((entry) => entry.key === key),
            };
          }}
          onAcknowledgeFailed={(key) => {
            if (acknowledging.current?.key === key) acknowledging.current = null;
          }}
        />
      ))}
    </Stack>
  );
  return (
    <Stack ref={listRef} tabIndex={-1} sx={{ minWidth: 0 }}>
      {critical.length === 0 && waiting.length === 0 && acknowledged.length === 0 && (
        <Typography variant="body2" sx={{ color: "text.secondary", py: 1.5 }}>
          {t("attentionEmpty")}
        </Typography>
      )}
      {(critical.length > 0 || warnings.length > 0) && rows([...critical, ...warnings])}
      {notices.length > 0 && (
        <>
          <Typography
            component="h3"
            variant="subtitle2"
            sx={{
              pt: 1.5,
              borderTop: critical.length + warnings.length > 0 ? 1 : 0,
              borderColor: "divider",
              color: "text.secondary",
            }}
          >
            {t("notices")}
          </Typography>
          {rows(notices)}
        </>
      )}
      {acknowledged.length > 0 && (
        <>
          <Button
            onClick={() => setShowAcknowledged(!showAcknowledged)}
            aria-expanded={showAcknowledged}
            aria-controls={showAcknowledged ? acknowledgedId : undefined}
            endIcon={
              <ExpandMoreIcon sx={{ transform: showAcknowledged ? "rotate(180deg)" : undefined }} />
            }
            sx={{ alignSelf: "flex-start", my: 0.5 }}
          >
            {t("attentionAcknowledged", { count: acknowledged.length })}
          </Button>
          <Collapse in={showAcknowledged} unmountOnExit>
            <Box id={acknowledgedId}>{rows(acknowledged)}</Box>
          </Collapse>
        </>
      )}
    </Stack>
  );
}
