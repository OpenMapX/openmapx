"use client";

import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import IconButton from "@mui/material/IconButton";
import ListItemButton from "@mui/material/ListItemButton";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import Link from "next/link";
import type { ReactNode } from "react";

// Client components, because a server component cannot hand `Link` to MUI. A
// link around a MUI button would be two controls, the inner one without effect.

export function SettingsBackLink({ label }: { label: string }) {
  return (
    <IconButton component={Link} href="/" aria-label={label} size="small">
      <ArrowBackIcon />
    </IconButton>
  );
}

/** An entry of the settings start page that opens a page of its own. */
export function SettingsPageLink({
  href,
  icon,
  title,
  description,
}: {
  href: `/settings/${string}`;
  icon: ReactNode;
  title: string;
  description?: string;
}) {
  return (
    <ListItemButton component={Link} href={href}>
      <ListItemIcon>{icon}</ListItemIcon>
      <ListItemText primary={title} secondary={description} />
      <ChevronRightIcon color="action" />
    </ListItemButton>
  );
}
