"use client";

import ExpandLessIcon from "@mui/icons-material/ExpandLess";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import Box from "@mui/material/Box";
import type { ReactNode } from "react";
import { ClickableRow } from "@/components/ui/ClickableRow";

export function DisclosureHeader({
  icon,
  children,
  expanded,
  onClick,
}: {
  icon: ReactNode;
  children: ReactNode;
  expanded?: boolean;
  onClick: () => void;
}) {
  const content = (
    <>
      <Box
        component="span"
        sx={{
          display: "flex",
          color: "primary.main",
          width: 24,
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        {icon}
      </Box>
      <Box component="span" sx={{ flex: 1, minWidth: 0 }}>
        {children}
      </Box>
    </>
  );
  const sx = { display: "flex", alignItems: "center", gap: 2, px: 2, py: 1.25 };
  if (expanded === undefined) return <Box sx={sx}>{content}</Box>;
  const Chevron = expanded ? ExpandLessIcon : ExpandMoreIcon;
  return (
    <ClickableRow
      aria-expanded={expanded}
      onClick={onClick}
      sx={{ ...sx, "&:hover": { bgcolor: "action.hover" } }}
    >
      {content}
      <Chevron fontSize="small" sx={{ color: "text.secondary", flexShrink: 0 }} />
    </ClickableRow>
  );
}
