import CheckCircleOutlineIcon from "@mui/icons-material/CheckCircleOutlined";
import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import ErrorOutlineIcon from "@mui/icons-material/ErrorOutlined";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import ListItemButton from "@mui/material/ListItemButton";
import Paper from "@mui/material/Paper";
import Typography from "@mui/material/Typography";
import type { AdminOverview } from "@openmapx/core/api-contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useAdminFormat } from "@/lib/admin/adminFormat";
import { adminDestinations } from "@/lib/admin/adminNavigation";
import { useAdminNavigationAccess } from "../shared/AdminNavigationContext";
import { AdminPageHeader } from "../shared/AdminPageHeader";

type InstanceData = Pick<AdminOverview, "systemHealth" | "users" | "services" | "integrations">;

export function OverviewHeader({ systemHealth }: Pick<InstanceData, "systemHealth">) {
  const t = useTranslations("adminOverview");
  const access = useAdminNavigationAccess();
  const health = adminDestinations(access).find((entry) => entry.id === "health");
  const { status, unhealthyCount } = systemHealth;
  const { Icon, color, label } = (
    {
      pass: { Icon: CheckCircleOutlineIcon, color: "success", label: t("allSystemsOperational") },
      degraded: { Icon: WarningAmberIcon, color: "warning", label: t("degraded") },
      down: { Icon: ErrorOutlineIcon, color: "error", label: t("majorOutage") },
    } as const
  )[status];

  return (
    <Box
      sx={{
        display: "grid",
        alignItems: "center",
        columnGap: 1,
        gridTemplateColumns: { xs: "auto minmax(0,1fr)", sm: "auto minmax(0,1fr) auto" },
      }}
    >
      <AdminPageHeader title={t("overview")} />
      <Button
        component="a"
        href="#overview-attention"
        onClick={(event) => {
          event.preventDefault();
          const target = document.getElementById("overview-attention");
          target?.focus({ preventScroll: true });
          target?.scrollIntoView?.({ block: "nearest" });
        }}
        color="inherit"
        startIcon={<Icon color={color} />}
        endIcon={<ChevronRightIcon />}
        sx={{
          gridColumn: { xs: "1 / -1", sm: 2 },
          gridRow: { xs: 2, sm: 1 },
          justifySelf: "start",
          px: { xs: 0.5, sm: 1.5 },
          fontWeight: 550,
          textAlign: "left",
        }}
      >
        {t("systemHealth")}: {label}
        {unhealthyCount > 0 && `, ${t("issueCount", { count: unhealthyCount })}`}
      </Button>
      <Box
        sx={{
          gridColumn: -2,
          gridRow: 1,
          display: "flex",
          justifyContent: "flex-end",
          flexWrap: "wrap",
        }}
      >
        {health && (
          <Button component={Link} href={health.href} color="inherit">
            {t("diagnostics")}
          </Button>
        )}
        <Button component={Link} href="/status">
          {t("publicStatus")}
        </Button>
      </Box>
    </Box>
  );
}

function SummaryLink({ href, label, details }: { href: string; label: string; details: string[] }) {
  return (
    <ListItemButton component={Link} href={href} sx={{ py: 1.25, px: 1.5, gap: 1, minWidth: 0 }}>
      <Box sx={{ flex: 1, overflowWrap: "anywhere" }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 650 }}>
          {label}
        </Typography>
        <Typography
          variant="body2"
          sx={{ color: "text.secondary", fontVariantNumeric: "tabular-nums" }}
        >
          {details.filter(Boolean).join(", ")}
        </Typography>
      </Box>
      <ChevronRightIcon fontSize="small" color="action" />
    </ListItemButton>
  );
}

export function InstanceSummary({
  services,
  users,
  integrations,
}: Omit<InstanceData, "systemHealth">) {
  const t = useTranslations("adminOverview");
  const format = useAdminFormat();
  const access = useAdminNavigationAccess();
  const serviceLink = adminDestinations(access).find((entry) => entry.id === "services");

  return (
    <Paper
      variant="outlined"
      sx={{
        display: "grid",
        gridTemplateColumns: {
          xs: "1fr",
          sm: services && serviceLink ? "repeat(3, 1fr)" : "repeat(2, 1fr)",
        },
        overflow: "hidden",
        "& > a + a": {
          borderStyle: "solid",
          borderWidth: 0,
          borderTopWidth: { xs: 1, sm: 0 },
          borderInlineStartWidth: { sm: 1 },
          borderColor: "divider",
        },
      }}
    >
      {services && serviceLink && (
        <SummaryLink
          href={serviceLink.href}
          label={t("services")}
          details={[
            t("runningCount", { count: services.running }),
            t("stoppedCount", { count: services.stopped }),
            services.unknown ? t("unknownCount", { count: services.unknown }) : "",
            services.unhealthy ? t("unhealthyCount", { count: services.unhealthy }) : "",
          ]}
        />
      )}
      <SummaryLink
        href="/admin/integrations"
        label={`${t("integrations")} (${format.number(integrations.total)})`}
        details={[
          t("enabledCount", { count: integrations.enabled }),
          integrations.unhealthy ? t("unhealthyCount", { count: integrations.unhealthy }) : "",
          integrations.unconfigured
            ? t("unconfiguredCount", { count: integrations.unconfigured })
            : "",
        ]}
      />
      <SummaryLink
        href="/admin/users"
        label={`${t("users")} (${format.number(users.total)})`}
        details={[
          t("activeCount", { count: users.activeSessions }),
          users.banned ? t("bannedCount", { count: users.banned }) : "",
        ]}
      />
    </Paper>
  );
}
