import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Divider from "@mui/material/Divider";
import Typography from "@mui/material/Typography";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

/** The page around whatever a link shares, with the way to the map. */
export function SharedPageFrame({ title, children }: { title: string; children: ReactNode }) {
  const t = useTranslations("share");
  // The root <body> is h-dvh overflow-hidden; this page owns its own scroll.
  return (
    <Box
      sx={{
        height: "100dvh",
        overflowY: "auto",
        bgcolor: "background.default",
        pt: "var(--omx-safe-top)",
        pb: "var(--omx-safe-bottom)",
        display: "flex",
        flexDirection: "column",
      }}
    >
      <Box
        component="header"
        sx={{ display: "flex", alignItems: "center", gap: 1.5, px: 2, py: 1.25 }}
      >
        <Typography
          component="a"
          href="/"
          variant="h6"
          sx={{ fontWeight: 700, color: "inherit", textDecoration: "none" }}
        >
          OpenMapX
        </Typography>
        <Typography
          variant="body2"
          noWrap
          sx={{ color: "text.secondary", display: { xs: "none", sm: "block" } }}
        >
          {title}
        </Typography>
        <Button variant="contained" size="small" href="/" sx={{ ml: "auto", flexShrink: 0 }}>
          {t("openInApp")}
        </Button>
      </Box>
      <Divider />
      {children}
    </Box>
  );
}
