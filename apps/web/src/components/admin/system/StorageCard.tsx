"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import LinearProgress from "@mui/material/LinearProgress";

import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { getAdminSystemStorage } from "@openmapx/core/api-admin-sdk";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { ErrorState } from "@/components/admin/shared/ErrorState";
import { useActivityClient } from "@/lib/admin/activityQueries";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { SERVICE_READ_TIMEOUT_MS } from "@/lib/admin/serviceAdmin";

export function StorageCard() {
  const t = useTranslations("adminSystem.health");
  const format = useAdminFormat();
  const { client, apiUrl } = useActivityClient();
  const storage = useQuery({
    queryKey: ["admin", "system", "health", apiUrl, "storage"],
    queryFn: ({ signal }) =>
      getAdminSystemStorage({ client, signal, timeoutMs: SERVICE_READ_TIMEOUT_MS }),
    retry: false,
    refetchInterval: 30_000,
  });
  const data = storage.data?.data;
  // Only fold reciprocal reports with identical measurements. Different
  // capacity, inode counts or severity must remain independently visible.
  const seen = new Set<string>();
  return (
    <Box component="section" sx={{ minWidth: 0 }}>
      <Typography component="h2" variant="subtitle1" sx={{ mb: 2 }}>
        {t("storage")}
      </Typography>
      {storage.isPending ? (
        <Typography>{t("loading")}</Typography>
      ) : storage.isError ? (
        <ErrorState message={t("storageFailed")} onRetry={() => void storage.refetch()} />
      ) : data && "filesystems" in data ? (
        <Stack sx={{ gap: 1.5 }}>
          <Box
            sx={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit,minmax(min(100%, 22rem),1fr))",
              gap: 2,
            }}
          >
            {data.filesystems.map((filesystem) => {
              const { id, sharedWith, totalBytes, freeBytes, totalInodes, freeInodes, level } =
                filesystem;
              const key = JSON.stringify([
                [id, ...sharedWith].sort(),
                totalBytes,
                freeBytes,
                totalInodes,
                freeInodes,
                level,
              ]);
              if (seen.has(key)) return null;
              seen.add(key);
              const ratio =
                totalBytes > 0 ? Math.min(1, Math.max(0, 1 - freeBytes / totalBytes)) : null;
              return (
                <Box key={filesystem.id}>
                  <Typography component="h3" variant="subtitle2">
                    {filesystem.id}
                  </Typography>
                  {filesystem.sharedWith.length > 0 && (
                    <Typography variant="body2" sx={{ color: "text.secondary" }}>
                      {t("sharedWith", { names: filesystem.sharedWith.join(", ") })}
                    </Typography>
                  )}
                  <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap", alignItems: "baseline" }}>
                    <Typography
                      variant="body2"
                      sx={{
                        fontWeight: 600,
                        color:
                          level === "critical"
                            ? "error.main"
                            : level === "warning"
                              ? "var(--mui-palette-Alert-warningColor)"
                              : "text.primary",
                      }}
                    >
                      {t("storageLevel", { level })}
                    </Typography>
                    {ratio !== null && (
                      <Typography variant="body2">
                        {t("used", { percent: format.percent(ratio) })}
                      </Typography>
                    )}
                    <Typography variant="body2">
                      {t("freeBytes", {
                        free: format.bytes(filesystem.freeBytes),
                        capacity: format.bytes(filesystem.totalBytes),
                      })}
                    </Typography>
                  </Stack>
                  {ratio !== null && (
                    <LinearProgress
                      variant="determinate"
                      value={ratio * 100}
                      color={
                        level === "critical" ? "error" : level === "warning" ? "warning" : "inherit"
                      }
                      aria-label={t("storageUsed", { name: id })}
                      sx={{ my: 1 }}
                    />
                  )}
                  <Typography variant="body2" color="textSecondary">
                    {filesystem.freeInodes === null
                      ? t("inodesUnavailable")
                      : t("freeInodes", { count: filesystem.freeInodes })}
                  </Typography>
                </Box>
              );
            })}
          </Box>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {t("measuredAt", { when: format.timestamp(data.measuredAt) })}
          </Typography>
        </Stack>
      ) : (
        <Typography>{t("unavailable")}</Typography>
      )}
      <Stack direction="row" sx={{ gap: 1, mt: 1, flexWrap: "wrap" }}>
        <Button component={Link} href="/admin/data">
          {t("data")}
        </Button>
        <Button component={Link} href="/admin/system/backups">
          {t("backups")}
        </Button>
      </Stack>
    </Box>
  );
}
