"use client";

import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";
import { useEffect } from "react";
import { clientLog } from "@/lib/clientLog";

/**
 * The last boundary under the root layout: an unexpected render error shows
 * this page with a way back instead of a blank document. Sections that can
 * fail on their own keep a boundary of their own (`SectionErrorBoundary`).
 */
export default function AppError({ error, retry }: { error: unknown; retry: () => void }) {
  const t = useTranslations("appError");
  useEffect(() => {
    clientLog.error(error);
  }, [error]);

  return (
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
      <Box sx={{ width: "100%", maxWidth: 448, textAlign: "center" }}>
        <Typography component="h1" variant="h5" sx={{ fontWeight: 700, mb: 1 }}>
          {t("title")}
        </Typography>
        <Typography variant="body1" sx={{ color: "text.secondary", mb: 3 }}>
          {t("body")}
        </Typography>
        <Stack
          direction={{ xs: "column", sm: "row" }}
          spacing={1.5}
          sx={{ justifyContent: "center" }}
        >
          <Button variant="contained" onClick={() => retry()}>
            {t("retry")}
          </Button>
          <Button variant="outlined" onClick={() => window.location.reload()}>
            {t("reload")}
          </Button>
        </Stack>
      </Box>
    </Box>
  );
}
