"use client";

import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import { catchError, type ErrorInfo } from "next/error";
import { useTranslations } from "next-intl";
import { useEffect } from "react";
import { clientLog } from "@/lib/clientLog";

// `reset` re-renders the section on the client. `retry` would also refresh
// the route from the server, which a client-rendered section never needs.
function SectionErrorFallback(_props: object, { error, reset }: ErrorInfo) {
  return <SectionErrorNotice error={error} retry={reset} />;
}

function SectionErrorNotice({ error, retry }: { error: unknown; retry: () => void }) {
  const t = useTranslations("appError");
  useEffect(() => {
    clientLog.error("[section] render failed", error);
  }, [error]);
  return (
    <Typography variant="body2" sx={{ color: "text.secondary", py: 1 }} role="status">
      {t("sectionFailed")}{" "}
      <Button size="small" onClick={() => retry()} sx={{ verticalAlign: "baseline" }}>
        {t("retry")}
      </Button>
    </Typography>
  );
}

/**
 * Keeps a failing panel section to itself: the section shows a short notice
 * with a retry, and the rest of the panel and the map stay usable.
 */
export const SectionErrorBoundary = catchError(SectionErrorFallback);
