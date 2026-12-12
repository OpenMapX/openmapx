import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import CircularProgress from "@mui/material/CircularProgress";
import Stack from "@mui/material/Stack";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import type { AdminOverview } from "@openmapx/core/api-contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { adminJobHref } from "@/lib/admin/adminJobNavigation";
import { useActivityJobLabel } from "../activity/activityJobLabel";
import { useAuditActionLabel } from "../shared/auditActionLabel";
import { JobStatusChip } from "../shared/JobStatusChip";

function ActivityList({
  title,
  href,
  action,
  empty,
  children,
}: {
  title: string;
  href: string;
  action: string;
  empty: string;
  children: ReactNode[];
}) {
  return (
    <Box component="section" sx={{ minWidth: 0 }}>
      <Stack
        direction="row"
        sx={{ alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}
      >
        <Typography variant="subtitle1" component="h2">
          {title}
        </Typography>
        <Button component={Link} href={href}>
          {action}
        </Button>
      </Stack>
      {children.length ? (
        <Box
          component="ul"
          sx={{
            m: 0,
            p: 0,
            listStyle: "none",
            "& > li": {
              gap: 1,
              alignItems: "center",
              flexWrap: "wrap",
              py: 1,
              minHeight: 40,
              borderTop: "1px solid",
              borderColor: "divider",
              overflowWrap: "anywhere",
            },
          }}
        >
          {children}
        </Box>
      ) : (
        <Typography variant="body2" sx={{ color: "text.secondary", py: 1 }}>
          {empty}
        </Typography>
      )}
    </Box>
  );
}

export function RecentActivity({
  recentActivity,
  activeJobs,
}: Pick<AdminOverview, "recentActivity" | "activeJobs">) {
  const t = useTranslations("adminOverview");
  const format = useAdminFormat();
  const auditActionLabel = useAuditActionLabel();
  const activeJobLabel = useActivityJobLabel(activeJobs);
  return (
    <Box sx={{ display: "grid", gap: 3, gridTemplateColumns: { xs: "1fr", md: "1fr 1fr" } }}>
      <ActivityList
        title={t("recentActivity")}
        href="/admin/activity?tab=audit"
        action={t("viewAllActivity")}
        empty={t("noRecentActivity")}
      >
        {recentActivity.map((entry) => (
          <Stack component="li" direction="row" key={entry.id}>
            <Typography variant="body2">
              {auditActionLabel(entry.action)}
              {entry.targetId && (
                <Box component="span" sx={{ ml: 1, color: "text.secondary" }}>
                  {entry.targetId}
                </Box>
              )}
            </Typography>
            <Typography
              component="time"
              dateTime={entry.createdAt}
              variant="caption"
              sx={{ ml: "auto", color: "text.secondary", fontVariantNumeric: "tabular-nums" }}
            >
              {format.dateTime(entry.createdAt)}
            </Typography>
          </Stack>
        ))}
      </ActivityList>
      <ActivityList
        title={t("jobs")}
        href="/admin/activity?tab=jobs"
        action={t("viewAllJobs")}
        empty={t("noRecentJobs")}
      >
        {activeJobs.map((job) => (
          <Stack component="li" direction="row" key={`${job.source}:${job.id}`}>
            <Typography
              component={Link}
              href={adminJobHref({ id: job.id, source: job.source, returnTo: "/admin" })}
              variant="body2"
              sx={{ color: "primary.main", fontWeight: 600, mr: "auto" }}
            >
              {activeJobLabel(job)}
            </Typography>
            <JobStatusChip status={job.status} variant="outlined" />
            {job.status === "running" && job.progress != null && (
              <Tooltip title={format.percent(job.progress / 100)}>
                <CircularProgress
                  enableTrackSlot
                  size={16}
                  variant="determinate"
                  value={job.progress}
                  aria-label={activeJobLabel(job)}
                />
              </Tooltip>
            )}
            <Typography
              component="time"
              dateTime={job.finishedAt ?? job.createdAt}
              variant="caption"
              sx={{ color: "text.secondary", fontVariantNumeric: "tabular-nums" }}
            >
              {format.dateTime(job.finishedAt ?? job.createdAt)}
            </Typography>
          </Stack>
        ))}
      </ActivityList>
    </Box>
  );
}
