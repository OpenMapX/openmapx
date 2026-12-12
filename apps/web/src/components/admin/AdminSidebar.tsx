"use client";
import CloseIcon from "@mui/icons-material/Close";
import SystemIcon from "@mui/icons-material/DnsOutlined";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import IntegrationsIcon from "@mui/icons-material/ExtensionOutlined";
import ActivityIcon from "@mui/icons-material/History";
import DataIcon from "@mui/icons-material/LayersOutlined";
import UsersIcon from "@mui/icons-material/PeopleOutlined";
import PrivacyIcon from "@mui/icons-material/PrivacyTipOutlined";
import SettingsIcon from "@mui/icons-material/SettingsOutlined";
import OverviewIcon from "@mui/icons-material/SpaceDashboardOutlined";
import ExtensionsIcon from "@mui/icons-material/StorefrontOutlined";
import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import Drawer from "@mui/material/Drawer";
import IconButton from "@mui/material/IconButton";
import ListItemButton from "@mui/material/ListItemButton";
import Typography from "@mui/material/Typography";
import useMediaQuery from "@mui/material/useMediaQuery";
import { attentionBadge } from "@openmapx/core/api-contracts";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import {
  type AdminWorkspace,
  adminDestinationForPath,
  adminNavigationSections,
} from "@/lib/admin/adminNavigation";
import { useBackDismiss } from "@/lib/useBackDismiss";
import { useAttentionItems } from "./attention/useAttention";
import { SIDEBAR_WIDTH, TOPBAR_HEIGHT } from "./layoutConstants";

const ICONS: Record<AdminWorkspace, React.ElementType> = {
  overview: OverviewIcon,
  integrations: IntegrationsIcon,
  extensions: ExtensionsIcon,
  data: DataIcon,
  users: UsersIcon,
  privacy: PrivacyIcon,
  activity: ActivityIcon,
  settings: SettingsIcon,
  system: SystemIcon,
};
interface AdminSidebarProps {
  open: boolean;
  onClose: () => void;
  selfHosted?: boolean | null;
  role?: string;
}
const row = {
  gap: 1.5,
  minHeight: 42,
  borderRadius: 1,
  px: 1.5,
  py: 0.75,
  fontSize: "0.875rem",
  fontWeight: 550,
  overflowWrap: "anywhere",
  "&.Mui-selected": { color: "primary.main", fontWeight: 700 },
} as const;

export function AdminSidebar({
  open,
  onClose,
  selfHosted = null,
  role = "admin",
}: AdminSidebarProps) {
  const pathname = usePathname();
  const desktop = useMediaQuery("(min-width:900px)", { defaultMatches: true });
  const t = useTranslations("adminNavigation");
  const tCommon = useTranslations("common");
  useBackDismiss(open && !desktop, onClose);
  const onNavigate = (event: React.MouseEvent) => {
    if (
      !desktop &&
      !event.defaultPrevented &&
      event.button === 0 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey
    )
      onClose();
  };
  return (
    <Box
      sx={{
        width: { md: open ? SIDEBAR_WIDTH : 0 },
        flexShrink: 0,
        transition: "width 225ms cubic-bezier(0.4, 0, 0.6, 1)",
      }}
    >
      <Drawer
        variant={desktop ? "persistent" : "temporary"}
        open={open}
        onClose={onClose}
        slotProps={{ paper: desktop ? {} : { "aria-label": t("administration") } }}
        sx={{
          display: desktop ? { xs: "none", md: "block" } : undefined,
          "& .MuiDrawer-paper": {
            width: { xs: "min(88vw, 320px)", md: SIDEBAR_WIDTH },
            boxSizing: "border-box",
            bgcolor: "background.paper",
            borderColor: "divider",
            pt: "var(--omx-safe-top)",
            pb: "var(--omx-safe-bottom)",
          },
        }}
      >
        <Box
          sx={{
            display: "flex",
            gap: 1.5,
            alignItems: "center",
            px: 2.5,
            minHeight: TOPBAR_HEIGHT,
            flexShrink: 0,
            borderBottom: 1,
            borderColor: "divider",
          }}
        >
          <Box
            component="img"
            src="/icons/app/icon-192.png"
            width={32}
            height={32}
            alt=""
            sx={{ borderRadius: 1 }}
          />
          <Box sx={{ flex: 1 }}>
            <Typography variant="subtitle1" sx={{ fontWeight: 750 }}>
              {"OpenMapX"}
            </Typography>
            <Typography component="div" variant="caption" sx={{ color: "text.secondary" }}>
              {t("administration")}
            </Typography>
          </Box>
          {!desktop && (
            <IconButton onClick={onClose} aria-label={tCommon("close")}>
              <CloseIcon fontSize="small" />
            </IconButton>
          )}
        </Box>
        <AdminMenu
          key={pathname}
          pathname={pathname}
          role={role}
          selfHosted={selfHosted}
          open={open}
          onNavigate={onNavigate}
        />
      </Drawer>
    </Box>
  );
}

// Keyed by path so following a search result or going Back reveals its own group.
// Transient expansion is local to the menu and never causes route navigation.
function AdminMenu({
  pathname,
  role,
  selfHosted,
  open,
  onNavigate,
}: Omit<AdminSidebarProps, "onClose"> & {
  pathname: string;
  onNavigate: (event: React.MouseEvent) => void;
}) {
  const t = useTranslations("adminNavigation");
  const tShared = useTranslations("adminShared");
  const attention = useAttentionItems({ enabled: role === "admin" });
  const badge = attentionBadge(attention.data ?? []);
  const active = adminDestinationForPath(pathname);
  const sections = adminNavigationSections({ role, selfHosted });

  const [expanded, setExpanded] = useState<AdminWorkspace | null>(
    active?.workspace === "overview" ? "system" : (active?.workspace ?? null),
  );
  const nav = useRef<HTMLElement>(null);
  const expandedByUser = useRef(false);
  useEffect(() => {
    if (expandedByUser.current && expanded) {
      nav.current
        ?.querySelector('[aria-expanded="true"]')
        ?.parentElement?.scrollIntoView?.({ block: "nearest" });
    }
  }, [expanded]);
  useEffect(() => {
    if (open) nav.current?.querySelector("[aria-current]")?.scrollIntoView?.({ block: "nearest" });
  }, [open]);
  return (
    <Box
      component="nav"
      ref={nav}
      aria-label={t("administration")}
      sx={{ p: 1.25, overflowY: "auto", overscrollBehavior: "contain" }}
    >
      {sections.map((section, index) => (
        <Box
          key={section[0]?.workspace}
          sx={index ? { borderTop: 1, borderColor: "divider", mt: 1, pt: 1 } : undefined}
        >
          {section.map(({ workspace, entries }) => {
            const Icon = ICONS[workspace];
            const current = active?.workspace === workspace;
            const label = t(`primary.${workspace}`);
            const icon = (
              <Icon fontSize="small" sx={{ color: current ? "primary.main" : "text.secondary" }} />
            );
            const [entry] = entries;
            if (!entry) return null;
            if (entries.length === 1)
              return (
                <ListItemButton
                  key={workspace}
                  component={Link}
                  href={entry.href}
                  onClick={onNavigate}
                  selected={current}
                  aria-current={current ? "page" : undefined}
                  sx={row}
                >
                  {icon}
                  <Box component="span" sx={{ flex: 1 }}>
                    {label}
                  </Box>
                  {workspace === "overview" && badge.count > 0 && (
                    <Chip
                      size="small"
                      color={badge.color ?? "default"}
                      label={badge.count}
                      aria-label={tShared("attentionBellCount", { count: badge.count })}
                      sx={{ height: 22 }}
                    />
                  )}
                </ListItemButton>
              );
            const shown = expanded === workspace;
            return (
              <Box key={workspace}>
                <ListItemButton
                  component="button"
                  type="button"
                  aria-expanded={shown}
                  aria-controls={`admin-nav-${workspace}`}
                  selected={current && !shown}
                  onClick={() => {
                    expandedByUser.current = true;
                    setExpanded(shown ? null : workspace);
                  }}
                  sx={{ ...row, width: "100%" }}
                >
                  {icon}
                  <Box component="span" sx={{ flex: 1 }}>
                    {label}
                  </Box>
                  <ExpandMoreIcon
                    fontSize="small"
                    sx={{
                      color: "text.secondary",
                      transform: shown ? "rotate(180deg)" : undefined,
                    }}
                  />
                </ListItemButton>
                <Box
                  hidden={!shown}
                  id={`admin-nav-${workspace}`}
                  sx={{ ml: 2.625, pl: 1, borderLeft: 1, borderColor: "divider", my: 0.5 }}
                >
                  {entries.map((entry) => (
                    <ListItemButton
                      component={Link}
                      key={entry.id}
                      href={entry.href}
                      onClick={onNavigate}
                      selected={active?.id === entry.id}
                      aria-current={active?.id === entry.id ? "page" : undefined}
                      sx={{ ...row, minHeight: 36, fontSize: "0.8125rem", fontWeight: 500 }}
                    >
                      {entry.id === "data"
                        ? t("dataDirectory")
                        : t(`destinations.${entry.id}.label`)}
                    </ListItemButton>
                  ))}
                </Box>
              </Box>
            );
          })}
        </Box>
      ))}
    </Box>
  );
}
