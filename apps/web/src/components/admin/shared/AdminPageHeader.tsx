import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import IconButton from "@mui/material/IconButton";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

interface AdminPageHeaderProps {
  title: string;
  subtitle?: ReactNode;
  /** Right-aligned action(s): buttons, refresh icon, status chip. */
  actions?: ReactNode;
  badges?: ReactNode;
  /** Optional parent route for detail and workflow pages. */
  backHref?: string;
  backLabel?: string;
}

export function AdminPageHeader({
  title,
  subtitle,
  actions,
  badges,
  backHref,
  backLabel,
}: AdminPageHeaderProps) {
  const tCommon = useTranslations("common");
  return (
    <Stack
      component="header"
      direction="row"
      sx={{
        alignItems: "center",
        flexWrap: "wrap",
        justifyContent: "space-between",
        gap: 1,
        minHeight: 44,
      }}
    >
      <Stack
        direction="row"
        sx={{ gap: 1, alignItems: "center", minWidth: 0, maxWidth: "100%", flex: "1 1 13rem" }}
      >
        {backHref && (
          <IconButton component={Link} href={backHref} aria-label={backLabel ?? tCommon("back")}>
            <ArrowBackIcon fontSize="small" />
          </IconButton>
        )}
        <Stack sx={{ gap: 0.25, minWidth: 0 }}>
          <Stack direction="row" sx={{ gap: 1, alignItems: "center", flexWrap: "wrap" }}>
            <Typography component="h1" variant="h5" sx={{ overflowWrap: "anywhere" }}>
              {title}
            </Typography>
            {badges}
          </Stack>
          {subtitle && (
            <Typography
              component="div"
              variant="body2"
              sx={{ color: "text.secondary", maxWidth: "68ch", overflowWrap: "anywhere" }}
            >
              {subtitle}
            </Typography>
          )}
        </Stack>
      </Stack>
      {actions && (
        <Stack
          direction="row"
          sx={{ gap: 1, alignItems: "center", flexWrap: "wrap", maxWidth: "100%" }}
        >
          {actions}
        </Stack>
      )}
    </Stack>
  );
}
