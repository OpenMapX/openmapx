"use client";

import ListItem from "@mui/material/ListItem";
import ListItemButton from "@mui/material/ListItemButton";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import Typography from "@mui/material/Typography";
import Link from "next/link";
import type { ReactNode } from "react";
import { ICON_SIZE } from "@/integration-api/runtime/theme";

interface MenuRowProps {
  label: string;
  /** An outlined icon; rows without one (the help and legal links) are text only. */
  icon?: ReactNode;
  /** Trailing hint, such as a keyboard shortcut. */
  hint?: string;
  /** An in-app page to navigate to, besides calling `onClick`. */
  href?: `/${string}`;
  onClick?: () => void;
}

/** One entry of the main menu drawer. */
export function MenuRow({ label, icon, hint, href, onClick }: MenuRowProps) {
  const content = (
    <>
      {icon && (
        <ListItemIcon
          sx={{ minWidth: 44, color: "text.secondary", "& svg": { fontSize: ICON_SIZE.header } }}
        >
          {icon}
        </ListItemIcon>
      )}
      <ListItemText primary={label} slotProps={{ primary: { sx: { typography: "body2" } } }} />
      {hint && (
        <Typography component="kbd" variant="caption" sx={{ color: "text.secondary", ml: 1 }}>
          {hint}
        </Typography>
      )}
    </>
  );
  return (
    <ListItem disablePadding>
      {href ? (
        <ListItemButton component={Link} href={href} onClick={onClick} sx={ROW_SX}>
          {content}
        </ListItemButton>
      ) : (
        <ListItemButton onClick={onClick} sx={ROW_SX}>
          {content}
        </ListItemButton>
      )}
    </ListItem>
  );
}

const ROW_SX = { minHeight: 44, px: 2.5 } as const;
