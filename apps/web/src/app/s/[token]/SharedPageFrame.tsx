import Box from "@mui/material/Box";
import Divider from "@mui/material/Divider";
import Typography from "@mui/material/Typography";
import type { ReactNode } from "react";

interface Props {
  title: ReactNode;
  /** What can be done with what is shared. */
  action?: ReactNode;
  children: ReactNode;
}

/**
 * The page around whatever a link shares. The root <body> is h-dvh overflow-hidden;
 * the details below the map or beside it own their scroll, so the map stays in view.
 */
export function SharedPageFrame({ title, action, children }: Props) {
  return (
    <Box
      sx={{
        height: "100dvh",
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
        {/* A phone has no room for it beside the action. */}
        <Typography
          variant="body2"
          noWrap
          sx={{ color: "text.secondary", display: { xs: "none", sm: "block" } }}
        >
          {title}
        </Typography>
        <Box sx={{ ml: "auto", flexShrink: 0 }}>{action}</Box>
      </Box>
      <Divider />
      {children}
    </Box>
  );
}
