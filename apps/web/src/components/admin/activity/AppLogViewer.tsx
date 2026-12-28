"use client";

import PauseIcon from "@mui/icons-material/Pause";
import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import RefreshIcon from "@mui/icons-material/Refresh";
import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import FormControl from "@mui/material/FormControl";
import IconButton from "@mui/material/IconButton";
import InputLabel from "@mui/material/InputLabel";
import MenuItem from "@mui/material/MenuItem";
import Select from "@mui/material/Select";
import Skeleton from "@mui/material/Skeleton";
import Stack from "@mui/material/Stack";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { listAdminLogs, unwrapAdminResponse } from "@openmapx/core/api-admin-sdk";
import type { AdminLogEntry } from "@openmapx/core/api-contracts";
import { THEME_COLORS } from "@openmapx/core/theme";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { useDebouncedValue } from "@/hooks/useTimers";
import { RADIUS } from "@/integration-api/runtime/theme";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { AdminTablePagination } from "../shared/AdminTablePagination";
import { AdminTableSurface } from "../shared/AdminTableSurface";
import { ErrorState } from "../shared/ErrorState";
import { TableSearchField } from "../shared/TableToolbar";
import { useServerPagination } from "../shared/tableHooks";

type AppLogEntry = AdminLogEntry;

const LEVEL_COLORS: Record<string, string> = {
  trace: "#9e9e9e",
  debug: "#64b5f6",
  info: "#4caf50",
  warn: "#ff9800",
  error: "#ff897f",
  fatal: "#e5a5ef",
};

type LogStore = "memory" | "stored";

/** The memory ring holds every level; the database keeps warnings and above. */
const LEVEL_OPTIONS: Record<LogStore, string[]> = {
  memory: ["all", "debug", "info", "warn", "error"],
  stored: ["all", "warn", "error"],
};

const TIME_RANGES: Record<string, number | undefined> = {
  last15m: 15 * 60 * 1000,
  last1h: 60 * 60 * 1000,
  last6h: 6 * 60 * 60 * 1000,
  last24h: 24 * 60 * 60 * 1000,
  last7d: 7 * 24 * 60 * 60 * 1000,
  all: undefined,
};

/** Each store opens on the filters that show its useful range. */
const STORE_DEFAULTS: Record<LogStore, { level: string; timeRange: string }> = {
  memory: { level: "info", timeRange: "last1h" },
  stored: { level: "all", timeRange: "all" },
};

function LogLine({ entry, showDate }: { entry: AppLogEntry; showDate: boolean }) {
  const color = LEVEL_COLORS[entry.level] ?? "#9e9e9e";
  const format = useAdminFormat();
  const time = format.preciseTime(entry.time);

  return (
    <Box
      sx={{
        display: "flex",
        flexWrap: { xs: "wrap", sm: "nowrap" },
        columnGap: 1,
        py: 0.25,
        px: 1,
        "&:hover": { bgcolor: "action.hover" },
        fontFamily: "monospace",
        typography: "caption",
        borderBottom: "1px solid",
        borderColor: "divider",
      }}
    >
      <Typography
        component="span"
        variant="caption"
        sx={{ color: "grey.500", fontFamily: "monospace", flexShrink: 0 }}
      >
        {showDate ? `${format.date(entry.time)}, ${time}` : time}
      </Typography>
      <Typography
        component="span"
        variant="caption"
        sx={{ color, fontWeight: 700, flexShrink: 0, width: 44 }}
      >
        {entry.level.toUpperCase()}
      </Typography>
      <Typography
        component="span"
        variant="caption"
        sx={{
          color: THEME_COLORS.dark.primary,
          flexShrink: 0,
          width: { sm: 140 },
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {/* biome-ignore lint/plugin/noRawCodeCopy: a log source is the name of the component that wrote the line */}
        {entry.source}
      </Typography>
      <Typography
        component="span"
        variant="caption"
        sx={{
          color: "grey.100",
          fontFamily: "monospace",
          flexGrow: 1,
          overflowWrap: "anywhere",
        }}
      >
        {entry.message}
        {entry.metadata && Object.keys(entry.metadata).length > 0 && (
          <Box component="span" sx={{ color: "grey.500", ml: 1 }}>
            {JSON.stringify(entry.metadata)}
          </Box>
        )}
      </Typography>
    </Box>
  );
}

export function AppLogViewer() {
  const t = useTranslations("adminActivity.logs");
  const { client } = useActivityClient();
  const qc = useQueryClient();
  const [store, setStore] = useState<LogStore>("memory");
  const [levelFilter, setLevelFilter] = useState(STORE_DEFAULTS.memory.level);
  const [sourceFilter, setSourceFilter] = useState("all");
  const [timeRange, setTimeRange] = useState(STORE_DEFAULTS.memory.timeRange);
  const [searchInput, setSearchInput] = useState("");
  const search = useDebouncedValue(searchInput, 250).trim();
  const [autoRefresh, setAutoRefresh] = useState(true);
  const { page, rowsPerPage, offset, setPage, paginationProps } = useServerPagination(100);
  const newestRef = useRef<HTMLDivElement>(null);

  const sinceMs = TIME_RANGES[timeRange];
  const since = sinceMs ? Date.now() - sinceMs : undefined;

  const tCommon = useTranslations("common");
  const { data, isError, refetch, isFetching } = useQuery({
    queryKey: [
      "admin",
      "logs",
      store,
      levelFilter,
      sourceFilter,
      timeRange,
      search,
      page,
      rowsPerPage,
    ],
    queryFn: async ({ signal }) =>
      unwrapAdminResponse(
        await listAdminLogs(
          {
            store,
            limit: String(rowsPerPage),
            offset: String(offset),
            ...(levelFilter && levelFilter !== "all" ? { level: levelFilter } : {}),
            ...(sourceFilter && sourceFilter !== "all" ? { source: sourceFilter } : {}),
            ...(since ? { since: String(since) } : {}),
            ...(search ? { search } : {}),
          },
          { client, signal },
        ),
      ),
    // Stored rows are written in the background and kept for days; the
    // refresh button reloads them on demand instead of a poll.
    refetchInterval: store === "memory" && autoRefresh ? 5000 : false,
  });

  const handleStoreChange = (next: LogStore | null) => {
    if (!next || next === store) return;
    setStore(next);
    setLevelFilter(STORE_DEFAULTS[next].level);
    setTimeRange(STORE_DEFAULTS[next].timeRange);
    setSourceFilter("all");
    setPage(0);
  };

  const handleAutoRefreshToggle = () => {
    const next = !autoRefresh;
    setAutoRefresh(next);
    if (next) {
      setPage(0);
      newestRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  };

  const sources = data?.sources ?? [];

  return (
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
            exclusive
            size="small"
            value={store}
            onChange={(_event, next: LogStore | null) => handleStoreChange(next)}
            aria-label={t("store")}
          >
            <ToggleButton value="memory">{t("storeMemory")}</ToggleButton>
            <ToggleButton value="stored">{t("storeStored")}</ToggleButton>
          </ToggleButtonGroup>

          <FormControl size="small" sx={{ minWidth: 100 }}>
            <InputLabel id="admin-level-label">{t("level")}</InputLabel>
            <Select
              labelId="admin-level-label"
              value={levelFilter}
              label={t("level")}
              onChange={(e) => {
                setLevelFilter(e.target.value);
                setPage(0);
              }}
            >
              {LEVEL_OPTIONS[store].map((l) => (
                <MenuItem key={l} value={l}>
                  {t("levelOption", { level: l })}
                </MenuItem>
              ))}
            </Select>
          </FormControl>

          <FormControl size="small" sx={{ minWidth: 140 }}>
            <InputLabel id="admin-source-label">{t("source")}</InputLabel>
            <Select
              labelId="admin-source-label"
              value={sourceFilter}
              label={t("source")}
              onChange={(e) => {
                setSourceFilter(e.target.value);
                setPage(0);
              }}
            >
              <MenuItem value="all">{t("allSources")}</MenuItem>
              {sources.map((s) => (
                <MenuItem key={s} value={s}>
                  {s}
                </MenuItem>
              ))}
            </Select>
          </FormControl>

          <FormControl size="small" sx={{ minWidth: 120 }}>
            <InputLabel id="admin-timeRange-label">{t("timeRange")}</InputLabel>
            <Select
              labelId="admin-timeRange-label"
              value={timeRange}
              label={t("timeRange")}
              onChange={(e) => {
                setTimeRange(e.target.value);
                setPage(0);
              }}
            >
              {Object.keys(TIME_RANGES).map((r) => (
                <MenuItem key={r} value={r}>
                  {t("timeRangeOption", { range: r })}
                </MenuItem>
              ))}
            </Select>
          </FormControl>

          <TableSearchField
            placeholder={t("search")}
            value={searchInput}
            onChange={(value) => {
              setSearchInput(value);
              setPage(0);
            }}
          />

          <Box sx={{ flexGrow: 1 }} />

          {data && (
            <Chip label={t("entries", { count: data.total })} size="small" variant="outlined" />
          )}

          {store === "memory" && (
            <Tooltip title={autoRefresh ? t("pauseAutoRefresh") : t("resumeAutoRefresh")}>
              <IconButton
                size="small"
                aria-label={autoRefresh ? t("pauseAutoRefresh") : t("resumeAutoRefresh")}
                onClick={handleAutoRefreshToggle}
              >
                {autoRefresh ? <PauseIcon fontSize="small" /> : <PlayArrowIcon fontSize="small" />}
              </IconButton>
            </Tooltip>
          )}

          <Tooltip title={t("refresh")}>
            <span>
              <IconButton
                size="small"
                aria-label={t("refresh")}
                onClick={() => void qc.invalidateQueries({ queryKey: ["admin", "logs"] })}
                disabled={isFetching}
              >
                {isFetching ? <CircularProgress size={16} /> : <RefreshIcon fontSize="small" />}
              </IconButton>
            </span>
          </Tooltip>
        </Stack>
      }
    >
      {isError && (
        <ErrorState
          message={tCommon(data ? "refreshFailed" : "loadFailed")}
          onRetry={() => void refetch()}
        />
      )}
      {(!isError || data) && (
        <Box
          sx={{
            bgcolor: "grey.900",
            borderRadius: RADIUS.card,
            border: "1px solid",
            borderColor: "divider",
            maxHeight: 520,
            overflowY: "auto",
            minHeight: 200,
          }}
        >
          {!data ? (
            <Stack
              sx={{
                gap: 0.5,
                p: 1,
              }}
            >
              {[1, 2, 3, 4, 5].map((i) => (
                <Skeleton key={i} variant="text" height={20} sx={{ bgcolor: "grey.800" }} />
              ))}
            </Stack>
          ) : !data.entries.length ? (
            <Box
              sx={{
                py: 6,
                textAlign: "center",
              }}
            >
              <Typography
                variant="body2"
                sx={{
                  color: "grey.600",
                  fontFamily: "monospace",
                }}
              >
                {t("empty")}
              </Typography>
            </Box>
          ) : (
            <>
              <div ref={newestRef} />
              {data.entries.map((entry) => (
                <LogLine key={entry.id} entry={entry} showDate={store === "stored"} />
              ))}
            </>
          )}
        </Box>
      )}
      {data && (
        <AdminTablePagination
          {...paginationProps}
          count={data.total}
          rowsPerPageOptions={[100, 200, 500]}
          hideSinglePage={false}
        />
      )}
    </AdminTableSurface>
  );
}
