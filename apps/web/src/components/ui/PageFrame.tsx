import Box from "@mui/material/Box";
import Paper from "@mui/material/Paper";
import type { ReactNode } from "react";

/**
 * The frame of a page that stands on its own, away from the map: a message, a
 * short form or a consent. The document itself does not scroll, so the frame
 * does. Its content sits in the middle while it fits and starts at the top
 * when it does not, which keeps the last button reachable on a phone held
 * sideways and at large text sizes.
 */
export function PageFrame({
  children,
  card = false,
  centered = false,
  maxWidth = 448,
}: {
  children: ReactNode;
  /** Puts the content on an outlined card, for a form or a decision. */
  card?: boolean;
  /** Centres the text, for a message. */
  centered?: boolean;
  maxWidth?: number;
}) {
  const content = { width: "100%", maxWidth, m: "auto" } as const;
  return (
    <Box
      component="main"
      sx={{
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        height: "100dvh",
        overflowY: "auto",
        bgcolor: "background.default",
        color: "text.primary",
        pt: "calc(24px + var(--omx-safe-top))",
        pb: "calc(24px + var(--omx-safe-bottom))",
        pl: "calc(16px + var(--omx-safe-left))",
        pr: "calc(16px + var(--omx-safe-right))",
      }}
    >
      {card ? (
        <Paper variant="outlined" sx={{ ...content, flexShrink: 0, p: { xs: 2.5, sm: 4 } }}>
          {children}
        </Paper>
      ) : (
        <Box sx={{ ...content, flexShrink: 0, textAlign: centered ? "center" : undefined }}>
          {children}
        </Box>
      )}
    </Box>
  );
}
