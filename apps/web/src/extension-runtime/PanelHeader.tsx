"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import type { ReactNode } from "react";
import { PanelDetailHeader } from "@/components/panels/shared/PanelDetailHeader";
import { usePanel } from "./integrationPanels";

/** The title row of an integration's panel, with a button that closes it. */
export function PanelHeader({ title, subtitle }: { title: string; subtitle?: string }): ReactNode {
  const { close } = usePanel();
  return (
    <PanelDetailHeader onClose={close}>
      <Box sx={{ flex: 1, minWidth: 0, pl: 1 }}>
        <Typography component="h2" variant="subtitle1" noWrap sx={{ fontWeight: 600 }}>
          {title}
        </Typography>
        {subtitle && (
          <Typography variant="body2" noWrap sx={{ color: "text.secondary" }}>
            {subtitle}
          </Typography>
        )}
      </Box>
    </PanelDetailHeader>
  );
}
