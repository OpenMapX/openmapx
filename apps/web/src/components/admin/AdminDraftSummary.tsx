"use client";
import EditNoteIcon from "@mui/icons-material/EditNote";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Divider from "@mui/material/Divider";
import MenuItem from "@mui/material/MenuItem";
import Tooltip from "@mui/material/Tooltip";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import Menu from "@/components/ui/Menu";
import { useAdminDraftExit, useAdminDraftLinks } from "@/lib/admin/adminDraftContext";
import { adminDestinationForPath } from "@/lib/admin/adminNavigation";

export function AdminDraftSummary() {
  const links = useAdminDraftLinks();
  const requestExit = useAdminDraftExit();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const t = useTranslations("adminNavigation");
  const count = links.length;
  if (!count) return null;
  const close = () => setAnchor(null);
  return (
    <>
      <Tooltip describeChild title={t("reviewDrafts")}>
        <Button
          aria-haspopup="menu"
          aria-expanded={!!anchor}
          aria-label={t("drafts", { count })}
          sx={{
            minWidth: 44,
            px: 1,
            whiteSpace: "nowrap",
            color: "var(--mui-palette-Alert-warningColor)",
          }}
          size="small"
          color="warning"
          onClick={(event) => setAnchor(event.currentTarget)}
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
      <Menu
        open={!!anchor}
        anchorEl={anchor}
        onClose={close}
        slotProps={{ list: { "aria-label": t("reviewDrafts") } }}
      >
        {links.map((resumeHref) => {
          const path = resumeHref?.split("?")[0];
          const destination = path && adminDestinationForPath(path);
          if (!resumeHref || !path || !destination)
            return (
              <MenuItem disabled key={resumeHref ?? "unknown"}>
                {t("draftUnavailable")}
              </MenuItem>
            );
          return (
            <MenuItem
              key={resumeHref}
              component={Link}
              href={resumeHref}
              onClick={close}
              sx={{ overflowWrap: "anywhere", whiteSpace: "normal" }}
            >
              {t(`destinations.${destination.id}.label`)}
              {destination.id === "integrations" && ` · ${path.split("/").at(-1)}`}
            </MenuItem>
          );
        })}
        <Divider />
        <MenuItem
          sx={{ color: "var(--mui-palette-Alert-errorColor)" }}
          onClick={() => {
            close();
            void requestExit(t("discardDraftsHelp"));
          }}
        >
          {t("discardAll")}
        </MenuItem>
      </Menu>
    </>
  );
}
