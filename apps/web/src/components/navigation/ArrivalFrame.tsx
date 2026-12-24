import Box from "@mui/material/Box";
import type { ReactNode } from "react";
import { RADIUS } from "@/integration-api/runtime/theme";

export function ArrivalFrame({ children }: { children: ReactNode }) {
  return (
    <Box
      sx={{
        pointerEvents: "auto",
        mt: "auto",
        mx: { xs: 0, sm: "auto" },
        mb: { xs: 0, sm: "auto" },
        width: "100%",
        maxWidth: { xs: "100%", sm: 440 },
        maxHeight: { xs: "70dvh", sm: "calc(100dvh - 64px)" },
        overflowY: "auto",
        bgcolor: "background.paper",
        borderRadius: { xs: `${RADIUS.surface} ${RADIUS.surface} 0 0`, sm: RADIUS.surface },
        boxShadow: 6,
        overflowX: "hidden",
        pb: { xs: "var(--omx-safe-bottom)", sm: 0 },
      }}
    >
      {children}
    </Box>
  );
}
