"use client";

import CloseIcon from "@mui/icons-material/Close";
import DownloadIcon from "@mui/icons-material/Download";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import Drawer from "@mui/material/Drawer";
import IconButton from "@mui/material/IconButton";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { streamAdminServiceLogs } from "@openmapx/core/api-admin-sdk";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { useActivityClient } from "@/components/admin/activity/activityQueries";
import { adminErrorText } from "@/lib/admin/adminRequestError";
import { createBlobSink } from "@/lib/admin/downloadSink";
import { serviceOrThrow } from "@/lib/admin/serviceAdmin";

import { BoundedServiceLogBuffer } from "./service-log-buffer";

/** The quoted file name of a `Content-Disposition: attachment` header. */
function attachmentName(header: string | null): string | null {
  return /filename="([^"/\\]+)"/.exec(header ?? "")?.[1] ?? null;
}

/** UTC `yyyymmddThhmmssZ`, as the API names a downloaded log. */
function utcFileTimestamp(at: Date): string {
  return at
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

interface ServiceLogsDrawerProps {
  open: boolean;
  onClose: () => void;
  serviceId: string;
  serviceName: string;
}

export function ServiceLogsDrawer({
  open,
  onClose,
  serviceId,
  serviceName,
}: ServiceLogsDrawerProps) {
  return (
    <Drawer
      anchor="right"
      open={open}
      onClose={onClose}
      slotProps={{
        paper: {
          sx: {
            width: { xs: "100vw", sm: 640, md: 720 },
            display: "flex",
            flexDirection: "column",
          },
        },
      }}
    >
      <ServiceLogsPanel
        active={open}
        serviceId={serviceId}
        serviceName={serviceName}
        onClose={onClose}
      />
    </Drawer>
  );
}
export function ServiceLogsPanel({
  active,
  serviceId,
  serviceName,
  onClose,
}: Omit<ServiceLogsDrawerProps, "open" | "onClose"> & { active: boolean; onClose?: () => void }) {
  const { client, apiUrl } = useActivityClient();
  return active ? (
    <ServiceLogsSession
      key={JSON.stringify([apiUrl, serviceId, active])}
      open={active}
      onClose={onClose}
      serviceId={serviceId}
      serviceName={serviceName}
      client={client}
    />
  ) : null;
}

function ServiceLogsSession({
  open,
  onClose,
  serviceId,
  serviceName,
  client,
}: Omit<ServiceLogsDrawerProps, "onClose"> & { onClose?: () => void } & Pick<
    ReturnType<typeof useActivityClient>,
    "client"
  >) {
  const t = useTranslations("adminServices");
  const [output, setOutput] = useState({ lines: [] as string[], truncated: false });
  const [streaming, setStreaming] = useState(open),
    [error, setError] = useState<string | null>(null),
    [downloadError, setDownloadError] = useState<string | null>(null);
  const [tail, setTail] = useState(200),
    [follow, setFollow] = useState(true),
    [duration, setDuration] = useState(900),
    [paused, setPaused] = useState(false),
    [connection, setConnection] = useState(0),
    [downloading, setDownloading] = useState(false);
  const lines = output.lines;
  const request = useMemo(
    () => ({ tail, follow, duration, connection, idempotencyKey: crypto.randomUUID() }),
    [tail, follow, duration, connection],
  );
  const outputRef = useRef<HTMLDivElement>(null),
    abortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!open || paused) return;
    const controller = new AbortController(),
      buffer = new BoundedServiceLogBuffer();
    abortRef.current = controller;
    setOutput(buffer.snapshot());
    setError(null);
    setStreaming(true);
    void (async () => {
      try {
        await serviceOrThrow(
          streamAdminServiceLogs(
            serviceId,
            { "idempotency-key": request.idempotencyKey },
            {
              lines: request.tail,
              follow: request.follow,
              ...(request.follow ? { maxDurationSeconds: request.duration } : {}),
            },
            {
              client,
              signal: controller.signal,
              onTextChunk: (chunk) => {
                if (controller.signal.aborted) return;
                buffer.append(chunk);
                setOutput(buffer.snapshot());
              },
            },
          ),
        );
        if (!controller.signal.aborted) {
          buffer.finish();
          setOutput(buffer.snapshot());
        }
      } catch (error) {
        if (!controller.signal.aborted) setError(adminErrorText(error, t("serviceRequestFailed")));
      } finally {
        if (!controller.signal.aborted) setStreaming(false);
      }
    })();
    return () => {
      controller.abort();
      if (abortRef.current === controller) abortRef.current = null;
    };
  }, [open, paused, serviceId, client, request, t]);

  useEffect(() => {
    if (open && lines.length > 0) {
      if (outputRef.current) outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [lines, open]);

  async function handleDownload() {
    setDownloading(true);
    setDownloadError(null);
    try {
      const chunks: string[] = [];
      const response = await streamAdminServiceLogs(
        serviceId,
        { "idempotency-key": crypto.randomUUID() },
        { lines: tail, follow: false, download: true },
        { client, onTextChunk: (chunk) => void chunks.push(chunk) },
      );
      await serviceOrThrow(Promise.resolve(response));
      const sink = createBlobSink(
        attachmentName(response.headers.get("content-disposition")) ??
          `${serviceId}-${utcFileTimestamp(new Date())}.log`,
        "text/plain;charset=utf-8",
      );
      await sink.write(new TextEncoder().encode(chunks.join("")), new AbortController().signal);
      await sink.close();
    } catch (error) {
      setDownloadError(adminErrorText(error, t("serviceRequestFailed")));
    } finally {
      setDownloading(false);
    }
  }

  function handleClose() {
    abortRef.current?.abort();
    setOutput({ lines: [], truncated: false });
    setError(null);
    setStreaming(false);
    onClose?.();
  }

  return (
    <Box
      sx={{
        display: "flex",
        flexDirection: "column",
        minHeight: 400,
        height: onClose ? "100%" : "min(70dvh,760px)",
        border: onClose ? 0 : 1,
        borderColor: "divider",
        borderRadius: onClose ? 0 : 2,
        overflow: "hidden",
      }}
    >
      <Stack
        direction="row"
        sx={{
          alignItems: "center",
          justifyContent: "space-between",
          px: 2,
          py: 1.5,
          borderBottom: 1,
          borderColor: "divider",
          flexShrink: 0,
        }}
      >
        <Stack
          direction="row"
          sx={{
            alignItems: "center",
            gap: 1,
          }}
        >
          <Typography
            variant="subtitle1"
            sx={{
              fontWeight: 700,
            }}
          >
            {t("logsTitle", { serviceName })}
          </Typography>
          {streaming && (
            <Chip
              label={follow ? t("following") : t("loadingSnapshot")}
              size="small"
              color="success"
              variant="outlined"
              sx={{ fontSize: "0.65rem" }}
            />
          )}
          {!streaming && lines.length > 0 && (
            <Chip
              label={t("lineCount", { count: lines.length })}
              size="small"
              variant="outlined"
              sx={{ fontSize: "0.65rem" }}
            />
          )}
        </Stack>
        {onClose && (
          <IconButton
            aria-label={t("closeServiceLogs")}
            size="small"
            onClick={handleClose}
            edge="end"
          >
            <CloseIcon fontSize="small" />
          </IconButton>
        )}
      </Stack>
      <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap", p: 2 }}>
        <TextField
          select
          size="small"
          label={t("tailLines")}
          value={tail}
          onChange={(e) => {
            setPaused(false);
            setTail(Number(e.target.value));
          }}
          sx={{ minWidth: 110 }}
        >
          {[100, 200, 500, 1000].map((lines) => (
            <MenuItem key={lines} value={lines}>
              {lines}
            </MenuItem>
          ))}
        </TextField>
        <TextField
          select
          size="small"
          label={t("logMode")}
          value={follow ? "follow" : "snapshot"}
          onChange={(e) => {
            setPaused(false);
            setFollow(e.target.value === "follow");
          }}
          sx={{ minWidth: 130 }}
        >
          <MenuItem value="follow">{t("follow")}</MenuItem>
          <MenuItem value="snapshot">{t("snapshot")}</MenuItem>
        </TextField>
        <TextField
          select
          size="small"
          label={t("followDuration")}
          disabled={!follow}
          value={duration}
          onChange={(e) => {
            setPaused(false);
            setDuration(Number(e.target.value));
          }}
          sx={{ minWidth: 150 }}
        >
          {[30, 60, 300, 900].map((seconds) => (
            <MenuItem key={seconds} value={seconds}>
              {t("durationSeconds", { count: seconds })}
            </MenuItem>
          ))}
        </TextField>
        {follow && (
          <Button
            disabled={!streaming && !paused}
            onClick={() => {
              if (paused) {
                setPaused(false);
                setConnection((value) => value + 1);
              } else {
                abortRef.current?.abort();
                setStreaming(false);
                setPaused(true);
              }
            }}
          >
            {paused ? t("resume") : t("pause")}
          </Button>
        )}
        <Button
          onClick={() => {
            setPaused(false);
            setConnection((value) => value + 1);
          }}
        >
          {follow ? t("reconnect") : t("reloadSnapshot")}
        </Button>
        <Tooltip title={t("downloadLogsHint", { count: tail })}>
          <span>
            <Button
              startIcon={<DownloadIcon fontSize="small" />}
              disabled={downloading}
              onClick={() => void handleDownload()}
            >
              {t("downloadLogs")}
            </Button>
          </span>
        </Tooltip>
      </Stack>
      {downloadError && (
        <Alert severity="error">{t("errorDetail", { error: downloadError })}</Alert>
      )}
      {output.truncated && <Alert severity="info">{t("earlierOutputWasDiscardedDisplay")}</Alert>}
      {!streaming && !error && (
        <Typography variant="caption" sx={{ px: 2, pb: 1 }}>
          {paused
            ? t("pausedResumeStartsAFresh")
            : follow
              ? t("logReaderEndedReconnectFor")
              : t("snapshotComplete")}
        </Typography>
      )}
      <Box
        ref={outputRef}
        role="region"
        aria-label={t("serviceLogOutput")}
        tabIndex={0}
        sx={{
          flex: 1,
          overflow: "auto",
          bgcolor: "#0d1117",
          p: 2,
        }}
      >
        {error && (
          <Typography
            variant="body2"
            sx={{
              color: "error.light",
              fontFamily: "monospace",
              mb: 1,
            }}
          >
            {t("errorDetail", { error })}
          </Typography>
        )}

        {lines.length === 0 && !streaming && !error && (
          <Typography
            variant="body2"
            sx={{
              color: "text.secondary",
              fontFamily: "monospace",
            }}
          >
            {t("noLogOutputAvailable")}
          </Typography>
        )}

        {lines.length === 0 && streaming && (
          <Typography
            variant="body2"
            sx={{
              color: "text.secondary",
              fontFamily: "monospace",
            }}
          >
            {t("waitingForLogOutput")}
          </Typography>
        )}

        <Box
          component="pre"
          sx={{
            margin: 0,
            fontFamily: "monospace",
            fontSize: "0.78rem",
            lineHeight: 1.6,
            color: "#e6edf3",
            whiteSpace: "pre-wrap",
            wordBreak: "break-all",
          }}
        >
          {lines.join("\n")}
        </Box>
      </Box>
    </Box>
  );
}
