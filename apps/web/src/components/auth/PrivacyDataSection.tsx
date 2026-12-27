"use client";

import DownloadIcon from "@mui/icons-material/Download";
import PrivacyTipIcon from "@mui/icons-material/PrivacyTip";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Divider from "@mui/material/Divider";
import List from "@mui/material/List";
import ListItem from "@mui/material/ListItem";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import Typography from "@mui/material/Typography";
import { acceptsWithdrawal } from "@openmapx/core/privacy";
import { useTranslations } from "next-intl";
import { type ComponentProps, forwardRef } from "react";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { downloadPrivacyDeviceData } from "@/lib/privacyDeviceData";
import { useSettledSessionAuthority } from "@/providers/SessionAuthorityBoundary";
import { PENDING_EXPORT_KEY, usePrivacyData } from "./usePrivacyData";

export { PENDING_EXPORT_KEY };

/** The section of whoever is signed in, read again once it is known who that is. */
export function PrivacyDataSection(props: ComponentProps<typeof AccountPrivacyData>) {
  const { authorityKey } = useSettledSessionAuthority();
  return <AccountPrivacyData key={authorityKey} {...props} />;
}

const AccountPrivacyData = forwardRef<
  HTMLHeadingElement,
  {
    /** Off on the privacy page, whose own header already names the section. */
    showTitle?: boolean;
  }
>(function AccountPrivacyData({ showTitle = true }, headingRef) {
  const t = useTranslations("account");
  const format = useDateTimeFormat();
  const dateLabel = (value: string | null | undefined) => {
    if (!value) return "";
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? "" : format.dateTime(parsed);
  };
  const { requests, loading, busy, error, clearError, download, withdraw } = usePrivacyData();

  return (
    <Box>
      {showTitle && (
        <Typography
          ref={headingRef}
          tabIndex={-1}
          variant="subtitle2"
          sx={{ fontWeight: 600, mb: 1.5, outlineOffset: 4 }}
        >
          {t("privacyData.title")}
        </Typography>
      )}
      <Typography variant="body2" sx={{ color: "text.secondary", mb: 1.5 }}>
        {t("privacyData.description")}
      </Typography>
      {error && (
        <Alert severity="warning" onClose={clearError} sx={{ mb: 1.5 }}>
          {error}
        </Alert>
      )}
      <Box sx={{ display: "flex", gap: 1, flexWrap: "wrap", mb: 1.5 }}>
        <Button
          variant="contained"
          size="small"
          startIcon={<PrivacyTipIcon />}
          onClick={() => void download()}
          loading={busy === "export"}
          loadingPosition="start"
          disabled={busy !== null}
        >
          {t("privacyData.downloadExport")}
        </Button>
        <Button
          variant="outlined"
          size="small"
          startIcon={<DownloadIcon />}
          onClick={() => void downloadPrivacyDeviceData()}
        >
          {t("privacyData.downloadDevice")}
        </Button>
      </Box>
      <Divider sx={{ my: 1.5 }} />
      {loading ? (
        <CircularProgress size={20} />
      ) : requests.length === 0 ? (
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("privacyData.noRequests")}
        </Typography>
      ) : (
        <List dense disablePadding>
          {requests.map((request) => (
            <ListItem
              key={request.id}
              disableGutters
              alignItems="flex-start"
              sx={{ display: "block", py: 1 }}
            >
              <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                <ListItemIcon sx={{ minWidth: 32 }}>
                  <PrivacyTipIcon fontSize="small" />
                </ListItemIcon>
                <ListItemText
                  primary={t(`privacyData.states.${request.status}`)}
                  secondary={t("privacyData.due", { date: dateLabel(request.dueAt) })}
                />
                <Chip
                  size="small"
                  label={
                    request.kind === "access_and_portability"
                      ? t("privacyData.accessAndPortability")
                      : request.kind === "portability"
                        ? t("privacyData.portability")
                        : t("privacyData.access")
                  }
                />
              </Box>
              {acceptsWithdrawal(request.status) && (
                <Box sx={{ pl: 4, display: "flex", gap: 1, flexWrap: "wrap", mt: 0.75 }}>
                  <Button
                    size="small"
                    color="warning"
                    onClick={() => void withdraw(request)}
                    disabled={busy !== null}
                  >
                    {t("privacyData.withdraw")}
                  </Button>
                </Box>
              )}
            </ListItem>
          ))}
        </List>
      )}
    </Box>
  );
});
