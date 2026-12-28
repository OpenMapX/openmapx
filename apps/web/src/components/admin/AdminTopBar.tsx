"use client";

import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import MapIcon from "@mui/icons-material/Map";
import MenuIcon from "@mui/icons-material/Menu";
import AppBar from "@mui/material/AppBar";
import Avatar from "@mui/material/Avatar";
import Breadcrumbs from "@mui/material/Breadcrumbs";
import IconButton from "@mui/material/IconButton";
import Toolbar from "@mui/material/Toolbar";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import { getInitials, proxyImageUrl } from "@openmapx/core";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { transitionFor } from "@/integration-api/runtime/theme";
import { useEmailText } from "@/lib/accountEmail";
import {
  type AdminNavigationAccess,
  adminDestinationForPath,
  adminDestinations,
} from "@/lib/admin/adminNavigation";
import { AdminDraftSummary } from "./AdminDraftSummary";
import { AdminSearch } from "./AdminSearch";
import { AdminJobTray } from "./activity/AdminJobTray";
import { AdminAttentionBell } from "./attention/AdminAttentionBell";
import { SIDEBAR_QUERY, SIDEBAR_WIDTH, TOPBAR_HEIGHT } from "./layoutConstants";

interface AdminTopBarProps {
  user: { id: string; name: string; email: string; image?: string; role?: string };
  selfHosted?: boolean | null;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
}
function useBreadcrumbs(access: AdminNavigationAccess) {
  const pathname = usePathname();
  const t = useTranslations("adminNavigation");
  const tIntegration = useTranslations("adminIntegrations");
  const topic = adminDestinationForPath(pathname);
  const crumbs: { label: string; href?: string }[] = [
    { label: t("administration"), href: "/admin" },
  ];
  if (!topic || topic.workspace === "overview" || !adminDestinations(access).includes(topic))
    return crumbs;
  if (topic.workspace !== topic.id) {
    crumbs.push({
      label: t(`primary.${topic.workspace}`),
      href: topic.workspace === "data" ? "/admin/data" : undefined,
    });
  }
  crumbs.push({ label: t(`destinations.${topic.id}.label`), href: topic.href });
  // Resource names belong in the page header. Avoid exposing a raw account id here.
  if (pathname === "/admin/integrations/bulk") {
    crumbs.push({ label: tIntegration("bulkConfigureIntegrations") });
  }
  return crumbs;
}

export function AdminTopBar({ user, selfHosted, sidebarOpen, onToggleSidebar }: AdminTopBarProps) {
  const ta = useTranslations("adminShared");
  const emailText = useEmailText();
  const pathname = usePathname();
  const breadcrumbs = useBreadcrumbs({ role: user.role, selfHosted });
  const avatarSrc = user.image ? proxyImageUrl(user.image) : undefined;

  return (
    <AppBar
      position="fixed"
      elevation={0}
      sx={{
        bgcolor: "background.paper",
        borderBottom: "1px solid",
        borderColor: "divider",
        color: "text.primary",
        pt: "var(--omx-safe-top)",
        [`@media ${SIDEBAR_QUERY}`]: {
          width: sidebarOpen ? `calc(100% - ${SIDEBAR_WIDTH}px)` : "100%",
          ml: sidebarOpen ? `${SIDEBAR_WIDTH}px` : 0,
        },
        transition: transitionFor(["width", "margin"], "panel"),
        zIndex: (theme) => theme.zIndex.drawer - 1,
      }}
    >
      <Toolbar
        sx={{
          gap: { xs: 0, sm: 0.75 },
          px: { xs: 1, sm: 2, lg: 3 },
          minHeight: `${TOPBAR_HEIGHT}px !important`,
        }}
      >
        <IconButton
          edge="start"
          onClick={onToggleSidebar}
          size="small"
          aria-label={ta("toggleNavigation")}
          aria-expanded={sidebarOpen}
        >
          <MenuIcon />
        </IconButton>

        <Breadcrumbs
          aria-label={ta("breadcrumb")}
          separator={<ChevronRightIcon fontSize="inline" />}
          sx={{
            flex: 1,
            minWidth: 0,
            "& .MuiBreadcrumbs-ol": { flexWrap: "nowrap" },
            "& .MuiBreadcrumbs-li": {
              minWidth: 0,
              overflow: "hidden",
              whiteSpace: "nowrap",
              textOverflow: "ellipsis",
            },
            "& .MuiBreadcrumbs-li:not(:last-child), & .MuiBreadcrumbs-separator": {
              display: { xs: "none", lg: "block" },
            },
          }}
        >
          {breadcrumbs.map((crumb, i) => {
            const isLast = i === breadcrumbs.length - 1;
            return (isLast && crumb.href === pathname) || !crumb.href ? (
              <Typography
                key={crumb.label}
                variant="body2"
                sx={{
                  color: isLast ? "text.primary" : "text.secondary",
                  fontWeight: isLast ? 650 : 500,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  maxWidth: 260,
                }}
              >
                {crumb.label}
              </Typography>
            ) : (
              <Typography
                key={crumb.label}
                variant="body2"
                component={Link}
                href={crumb.href}
                sx={{
                  color: "text.secondary",
                  textDecoration: "none",
                  "&:hover": { textDecoration: "underline" },
                }}
              >
                {crumb.label}
              </Typography>
            );
          })}
        </Breadcrumbs>

        {user.role === "admin" && (
          <>
            <AdminSearch role={user.role} selfHosted={selfHosted} actorId={user.id} />
            <AdminDraftSummary />
            <AdminJobTray />
            <AdminAttentionBell />
          </>
        )}
        <Tooltip title={ta("backToMap")}>
          <IconButton
            component={Link}
            href="/"
            size="small"
            color="inherit"
            aria-label={ta("backToMapLabel")}
          >
            <MapIcon fontSize="small" />
          </IconButton>
        </Tooltip>

        <Tooltip title={ta("nameEmail", { name: user.name, email: emailText(user.email) })}>
          <Avatar
            src={avatarSrc}
            alt={user.name}
            sx={{
              display: { xs: "none", sm: "flex" },
              width: 32,
              height: 32,
              typography: "caption",
              fontWeight: 500,
              bgcolor: "primary.main",
            }}
          >
            {!user.image && getInitials(user.name, user.email)}
          </Avatar>
        </Tooltip>
      </Toolbar>
    </AppBar>
  );
}
