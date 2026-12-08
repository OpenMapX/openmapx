"use client";

import Box from "@mui/material/Box";
import CssBaseline from "@mui/material/CssBaseline";
import { ThemeProvider } from "@mui/material/styles";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { appTheme } from "@/lib/appTheme";
import { apiAnswers, readUpdateMaintenance, type UpdateMaintenance } from "@/lib/updateMaintenance";

/** How often the page asks again whether the API is back. */
const RECHECK_MS = 15_000;

function reloadPage(): void {
  window.location.reload();
}

/**
 * Renders the app, unless the API does not answer while the release helper
 * reports an update in progress or failed: then the maintenance page takes its
 * place until the API answers again, and the page reloads into the release
 * that now runs.
 */
export function UpdateMaintenanceGate({
  children,
  onApiBack = reloadPage,
}: {
  children: ReactNode;
  onApiBack?: () => void;
}) {
  const { apiUrl } = useEnv();
  const [maintenance, setMaintenance] = useState<UpdateMaintenance | null>(null);
  const apiBack = useRef(onApiBack);
  apiBack.current = onApiBack;

  useEffect(() => {
    let cancelled = false;
    let shown = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      if (await apiAnswers(apiUrl)) {
        if (shown && !cancelled) apiBack.current();
        return;
      }
      const next = await readUpdateMaintenance();
      if (cancelled) return;
      if (next) {
        shown = true;
        setMaintenance(next);
      }
      // While the page shows, the API being down still means maintenance,
      // even after the helper cleared its status for a release starting up.
      if (shown) timer = setTimeout(() => void check(), RECHECK_MS);
    };
    void check();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [apiUrl]);

  return maintenance ? (
    <UpdateMaintenancePage state={maintenance.state} toRelease={maintenance.toRelease} />
  ) : (
    children
  );
}

/** The full-page notice the administrator's users see while an update keeps the API down. */
export function UpdateMaintenancePage({ state, toRelease }: Omit<UpdateMaintenance, "version">) {
  const t = useTranslations("updateMaintenance");
  const failed = state === "failed";
  const sentence = failed
    ? toRelease === null
      ? t("failedNoRelease")
      : t("failed", { toRelease })
    : toRelease === null
      ? t("updatingNoRelease")
      : t("updating", { toRelease });

  return (
    <ThemeProvider theme={appTheme}>
      <CssBaseline />
      <Box
        component="main"
        sx={{
          display: "flex",
          minHeight: "100dvh",
          alignItems: "center",
          justifyContent: "center",
          px: 3,
          py: 5,
        }}
      >
        <Box
          role={failed ? "alert" : "status"}
          sx={{ width: "100%", maxWidth: 448, textAlign: "center" }}
        >
          <Box
            sx={{
              mx: "auto",
              mb: 3,
              display: "flex",
              width: 64,
              height: 64,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: "50%",
              bgcolor: failed
                ? "rgba(var(--mui-palette-error-mainChannel) / 0.12)"
                : "var(--omx-brand-light)",
              color: failed ? "error.main" : "var(--omx-brand)",
            }}
          >
            {failed ? <FailedIcon /> : <UpdatingIcon />}
          </Box>
          <Typography
            component="h1"
            sx={{
              fontSize: 20,
              lineHeight: "28px",
              fontWeight: 600,
              letterSpacing: "-0.015em",
              overflowWrap: "anywhere",
            }}
          >
            {sentence}
          </Typography>
        </Box>
      </Box>
    </ThemeProvider>
  );
}

function UpdatingIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="32"
      height="32"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 0 1-15.5 6.2" />
      <path d="M3 12A9 9 0 0 1 18.5 5.8" />
      <path d="M18.5 2v3.8h-3.8" />
      <path d="M5.5 22v-3.8h3.8" />
    </svg>
  );
}

function FailedIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="32"
      height="32"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  );
}
