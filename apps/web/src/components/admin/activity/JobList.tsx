"use client";

import KeyboardArrowRightIcon from "@mui/icons-material/KeyboardArrowRight";
import RefreshIcon from "@mui/icons-material/Refresh";
import Autocomplete from "@mui/material/Autocomplete";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import IconButton from "@mui/material/IconButton";
import MenuItem from "@mui/material/MenuItem";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import TableCell from "@mui/material/TableCell";
import TableRow from "@mui/material/TableRow";
import TextField from "@mui/material/TextField";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { listAdminActivityJobs, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import {
  ADMIN_ACTIVITY_JOB_TYPE_PATTERN,
  ADMIN_JOB_TYPES,
  type AdminActivityJob,
  type AdminActivityJobSource,
  type AdminActivityJobsResponse,
  adminActivityJobSourceSchema,
} from "@openmapx/core/api-contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { ACTIVITY_READ_TIMEOUT_MS, useActivityClient } from "@/lib/admin/activityQueries";
import { parseAdminJobSelection } from "@/lib/admin/adminJobNavigation";
import { useAdminQueryState } from "@/lib/admin/useAdminQueryState";
import { AdminCatalogRow, AdminCatalogTable } from "../shared/AdminCatalogTable";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { JobStatusChip } from "../shared/JobStatusChip";
import { useJobTypeLabel } from "../shared/jobTypeLabel";
import { TableEmptyState } from "../shared/TableEmptyState";
import { ActorCell } from "./ActorCell";
import { useActivityJobLabel } from "./activityJobLabel";
import { JobDetail } from "./JobDetail";

type StatusFilter = "all" | "active" | "completed" | "failed";

function JobTypeFilter({
  source,
  type,
  onChange,
}: {
  source: AdminActivityJobSource | undefined;
  type: string;
  onChange: (type: string | null) => void;
}) {
  const t = useTranslations("adminActivity");
  const typeLabel = useJobTypeLabel();
  const [input, setInput] = useState(source === "application" && type ? typeLabel(type) : type);
  const invalid =
    source !== "application" && input !== "" && !ADMIN_ACTIVITY_JOB_TYPE_PATTERN.test(input);
  return (
    <Autocomplete
      autoSelect
      clearOnBlur={false}
      freeSolo={source !== "application"}
      size="small"
      value={type || null}
      inputValue={input}
      options={source === "application" ? [...ADMIN_JOB_TYPES] : []}
      getOptionLabel={(value) => (source === "application" ? typeLabel(value) : value)}
      onInputChange={(_, value, reason) => {
        if (reason !== "blur" && reason !== "reset") setInput(value);
      }}
      onChange={(_, value) => {
        if (!value || ADMIN_ACTIVITY_JOB_TYPE_PATTERN.test(value)) onChange(value || null);
      }}
      renderInput={(props) => (
        <TextField
          {...props}
          label={t("filterType")}
          error={invalid}
          helperText={invalid ? t("filterTypeInvalid") : undefined}
        />
      )}
      sx={{ minWidth: 0, width: { xs: "100%", sm: 240 } }}
    />
  );
}

function formatPayload(payload: unknown): string | null {
  if (payload == null) return null;
  if (Array.isArray(payload)) return JSON.stringify(payload);
  if (typeof payload !== "object") return String(payload);
  return Object.entries(payload)
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join(", ");
}

function JobRow({
  job,
  label,
  selected,
  onSelect,
}: {
  job: AdminActivityJob;
  label: string;
  selected: boolean;
  onSelect: (trigger: HTMLButtonElement | null) => void;
}) {
  const t = useTranslations("adminActivity");
  const dtf = useDateTimeFormat();
  const payload = formatPayload(job.payload);
  const trigger = useRef<HTMLButtonElement>(null);

  return (
    <AdminCatalogRow
      selected={selected}
      onClick={() => onSelect(trigger.current)}
      leading={
        <IconButton
          size="small"
          ref={trigger}
          aria-expanded={selected}
          aria-label={t("openJobId", { id: job.id })}
          onClick={(event) => {
            event.stopPropagation();
            onSelect(event.currentTarget);
          }}
        >
          <KeyboardArrowRightIcon fontSize="small" />
        </IconButton>
      }
      name={
        <>
          <Typography
            variant="body2"
            sx={{
              fontWeight: 500,
            }}
          >
            {label}
          </Typography>
          {payload && (
            <Tooltip title={payload} placement="bottom-start">
              <Typography
                variant="caption"
                noWrap
                sx={{
                  color: "text.secondary",
                  display: "block",
                  maxWidth: "min(32rem, 100%)",
                  width: "fit-content",
                }}
              >
                {payload}
              </Typography>
            </Tooltip>
          )}
          {job.source === "data-manager" && (
            <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
              {t("dataManager")}
            </Typography>
          )}
          {job.source === "integration-task" && (
            <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
              {t("integrationTask")}
            </Typography>
          )}
        </>
      }
      status={<JobStatusChip status={job.status} />}
      details={
        <ActorCell
          actorId={job.createdBy}
          actor={job.actor}
          fallbackLabel={
            job.source === "application"
              ? t(job.initiator === "watchdog" ? "actorWatchdog" : "actorSystem")
              : job.actorLabel
          }
        />
      }
      meta={
        <Tooltip title={dtf.dateTime(job.createdAt)}>
          <Typography
            variant="caption"
            sx={{
              color: "text.secondary",
            }}
          >
            {dtf.recent(job.createdAt)}
          </Typography>
        </Tooltip>
      }
    />
  );
}

function revealJob(element: HTMLElement | null) {
  element?.focus({ preventScroll: true });
  element?.scrollIntoView?.({ block: "start" });
}

export function JobList() {
  const t = useTranslations("adminActivity");
  const { apiUrl, client } = useActivityClient();
  const queryClient = useQueryClient();
  const { params, update } = useAdminQueryState();
  const selection = parseAdminJobSelection(params);
  const detail = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const selectedKey = selection && `${selection.source}:${selection.id}`;
  useEffect(() => {
    if (!opener.current) return;
    if (selectedKey) {
      revealJob(detail.current);
    } else {
      opener.current.focus();
      opener.current = null;
    }
  }, [selectedKey]);
  const legacySelection = selection !== null && params.get("jobSource") === null;
  const parsedSource = adminActivityJobSourceSchema.safeParse(params.get("source"));
  const sourceFilter = !legacySelection && parsedSource.success ? parsedSource.data : undefined;
  const rawType = params.get("type") ?? "";
  const typeFilter = ADMIN_ACTIVITY_JOB_TYPE_PATTERN.test(rawType) ? rawType : "";
  const rawStatus = params.get("status");
  const statusFilter: StatusFilter =
    rawStatus === "active" || rawStatus === "completed" || rawStatus === "failed"
      ? rawStatus
      : "all";
  const rawPage = params.get("page") ?? "0";
  const page = /^\d{1,6}$/.test(rawPage) ? Math.min(100000, Number(rawPage)) : 0;
  const rowsPerPage = 25,
    offset = page * rowsPerPage;

  const { data, isLoading, isFetching, isError } = useQuery<AdminActivityJobsResponse>({
    queryKey: [
      "admin",
      "jobs",
      "list",
      apiUrl,
      statusFilter,
      sourceFilter,
      typeFilter,
      rowsPerPage,
      offset,
    ],
    queryFn: async ({ signal }) =>
      unwrapAdminResponse(
        await listAdminActivityJobs(
          {
            limit: rowsPerPage,
            offset,
            status: statusFilter === "all" ? undefined : statusFilter,
            source: sourceFilter,
            type: typeFilter || undefined,
          },
          { client, signal, timeoutMs: ACTIVITY_READ_TIMEOUT_MS },
        ),
      ),
    refetchInterval: 5000,
  });
  const jobLabel = useActivityJobLabel(data?.jobs);

  return (
    <Stack sx={{ gap: 2 }}>
      {selection && (
        <Box
          component="section"
          ref={detail}
          tabIndex={-1}
          aria-label={t("selectedJob")}
          sx={{
            scrollMarginTop: 16,
            overflowWrap: "anywhere",
            p: 2,
            border: 1,
            borderColor: "divider",
            borderRadius: 2,
            bgcolor: "background.paper",
          }}
        >
          <Stack direction="row" sx={{ alignItems: "center", gap: 1, flexWrap: "wrap", mb: 1 }}>
            <Typography component="h2" variant="subtitle1" sx={{ flexGrow: 1 }}>
              {t("selectedJobHeading", {
                source: selection.source.replace("-", "_"),
                id: selection.id,
              })}
            </Typography>
            {selection.returnTo && (
              <Button component={Link} href={selection.returnTo} size="small">
                {t("returnToTask")}
              </Button>
            )}
            <Button
              size="small"
              onClick={() =>
                update({
                  job: null,
                  jobSource: null,
                  returnTo: null,
                  ...(legacySelection ? { source: null } : {}),
                })
              }
            >
              {t("closeJobDetails")}
            </Button>
          </Stack>
          <JobDetail
            key={`${selection.source}:${selection.id}`}
            jobId={selection.id}
            source={selection.source}
          />
        </Box>
      )}
      <AdminTableSurface
        toolbar={
          <Stack
            direction="row"
            sx={{
              alignItems: "center",
              gap: 1,
              flexWrap: "wrap",
            }}
          >
            <ToggleButtonGroup
              size="small"
              value={statusFilter}
              exclusive
              onChange={(_, v) => {
                if (v) {
                  update({ status: String(v), page: null }, "replace");
                }
              }}
            >
              <ToggleButton value="all">{t("all")}</ToggleButton>
              <ToggleButton value="active">{t("active")}</ToggleButton>
              <ToggleButton value="completed">{t("completed")}</ToggleButton>
              <ToggleButton value="failed">{t("failed")}</ToggleButton>
            </ToggleButtonGroup>

            <TextField
              select
              size="small"
              label={t("filterSource")}
              value={sourceFilter ?? ""}
              slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
              onChange={(event) =>
                update(
                  {
                    source: event.target.value || null,
                    type: null,
                    page: null,
                    job: null,
                    jobSource: null,
                    returnTo: null,
                  },
                  "replace",
                )
              }
              sx={{ width: { xs: "100%", sm: 170 } }}
            >
              <MenuItem value="">{t("all")}</MenuItem>
              <MenuItem value="application">{t("application")}</MenuItem>
              <MenuItem value="data-manager">{t("dataManager")}</MenuItem>
              <MenuItem value="integration-task">{t("integrationTask")}</MenuItem>
            </TextField>
            <JobTypeFilter
              key={`${sourceFilter}:${rawType}`}
              source={sourceFilter}
              type={rawType}
              onChange={(type) => update({ type, page: null }, "replace")}
            />

            <Box sx={{ flexGrow: 1, display: { xs: "none", sm: "block" } }} />

            <Chip
              label={t("jobCount", { count: data?.total ?? 0 })}
              size="small"
              variant="outlined"
            />

            <Tooltip title={t("refresh")}>
              <IconButton
                size="small"
                onClick={() =>
                  void queryClient.invalidateQueries({ queryKey: ["admin", "jobs", "list"] })
                }
                disabled={isFetching}
              >
                <RefreshIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          </Stack>
        }
      >
        <AdminCatalogTable
          label={t("jobs")}
          columns={{
            leading: null,
            name: t("job"),
            status: t("status"),
            details: t("actor"),
            meta: t("when"),
          }}
        >
          {isLoading ? (
            <TableRow>
              <TableCell colSpan={5}>
                <Skeleton variant="rounded" height={170} />
              </TableCell>
            </TableRow>
          ) : isError ? (
            <TableRow>
              <TableCell colSpan={5} align="center" sx={{ py: 6 }}>
                <Typography variant="body2" color="error" role="alert">
                  {t("failedToLoadJobs")}
                </Typography>
              </TableCell>
            </TableRow>
          ) : !data?.jobs.length ? (
            <TableEmptyState colSpan={5} message={t("noJobsFound")} />
          ) : (
            data.jobs.map((job) => (
              <JobRow
                key={`${job.source}:${job.id}`}
                job={job}
                label={jobLabel(job)}
                selected={selectedKey === `${job.source}:${job.id}`}
                onSelect={(trigger) => {
                  opener.current = trigger;
                  if (selectedKey === `${job.source}:${job.id}`) revealJob(detail.current);
                  update({
                    tab: "jobs",
                    job: job.id,
                    jobSource: job.source,
                    returnTo: null,
                    ...(legacySelection ? { source: null } : {}),
                  });
                }}
              />
            ))
          )}
        </AdminCatalogTable>
        <AdminTablePagination
          page={page}
          rowsPerPage={rowsPerPage}
          onPageChange={(_, next) => update({ page: String(next) }, "replace")}
          onRowsPerPageChange={() => {}}
          count={data?.total ?? 0}
          rowsPerPageOptions={[25]}
          hideSinglePage={false}
        />
      </AdminTableSurface>
    </Stack>
  );
}
