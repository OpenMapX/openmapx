"use client";
import EditNoteIcon from "@mui/icons-material/EditNote";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Tooltip from "@mui/material/Tooltip";
import { useTranslations } from "next-intl";
import { useAdminDraftCount, useAdminDraftExit } from "@/lib/admin/AdminDraftProvider";
export function AdminDraftSummary() {
  const count = useAdminDraftCount();
  const requestExit = useAdminDraftExit();
  const t = useTranslations("adminNavigation");
  if (!count) return null;
  return (
    <Tooltip describeChild title={t("discardDraftsHelp")}>
      <Button
        aria-label={t("drafts", { count })}
        sx={{
          minWidth: 40,
          px: 1,
          whiteSpace: "nowrap",
          color: "var(--mui-palette-Alert-warningColor)",
        }}
        size="small"
        color="warning"
        onClick={() => void requestExit(t("discardDraftsHelp"))}
      >
        <Box component="span" sx={{ display: { xs: "none", lg: "inline" } }}>
          {t("drafts", { count })}
        </Box>
        <Box
          component="span"
          sx={{ display: { xs: "inline-flex", lg: "none" }, alignItems: "center" }}
        >
          <EditNoteIcon fontSize="small" />
          {count}
        </Box>
      </Button>
    </Tooltip>
  );
}
