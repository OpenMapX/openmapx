"use client";

import NotificationsOutlinedIcon from "@mui/icons-material/NotificationsOutlined";
import Badge from "@mui/material/Badge";
import Button from "@mui/material/Button";
import IconButton from "@mui/material/IconButton";
import LinearProgress from "@mui/material/LinearProgress";
import Stack from "@mui/material/Stack";
import Typography from "@mui/material/Typography";
import { attentionBadge } from "@openmapx/core/api-contracts";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import Popover from "@/components/ui/Popover";
import { CompactAlert } from "../shared/CompactAlert";
import { AttentionList } from "./AttentionList";
import { useAttentionItems } from "./useAttention";

export function AdminAttentionBell() {
  const t = useTranslations("adminShared");
  const query = useAttentionItems();
  const badge = attentionBadge(query.data ?? []);
  const waiting = query.data?.filter((item) => item.acknowledgedAt === null) ?? [];
  const acknowledged =
    query.data?.filter((item) => item.acknowledgedAt !== null && item.clearance === "condition") ??
    [];
  const visible = [...waiting, ...acknowledged]
    .sort((a, b) => Number(b.severity === "critical") - Number(a.severity === "critical"))
    .slice(0, 8);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const id = useId();
  return (
    <>
      <IconButton
        size="small"
        aria-label={t("attentionBellCount", { count: badge.count })}
        aria-expanded={!!anchor}
        aria-haspopup="dialog"
        aria-controls={anchor ? id : undefined}
        onClick={(event) => setAnchor(event.currentTarget)}
      >
        <Badge badgeContent={badge.count} color={badge.color ?? "default"}>
          <NotificationsOutlinedIcon fontSize="small" />
        </Badge>
      </IconButton>
      <Popover
        open={!!anchor}
        anchorEl={anchor}
        onClose={() => setAnchor(null)}
        anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
        transformOrigin={{ vertical: "top", horizontal: "right" }}
      >
        {/* Only the items scroll, so the title and Show all stay in view. */}
        <Stack
          id={id}
          role="dialog"
          aria-label={t("attentionBellTitle")}
          sx={{
            width: 420,
            maxWidth: "calc(100vw - 32px)",
            maxHeight: "min(640px, calc(100dvh - 96px))",
            overflow: "hidden",
          }}
        >
          <Typography variant="subtitle2" sx={{ px: 2, pt: 2, pb: 1.5, flexShrink: 0 }}>
            {t("attentionBellTitle")}
          </Typography>
          <Stack
            sx={{ px: 2, pb: 1.5, gap: 1.5, flex: "1 1 auto", minHeight: 0, overflowY: "auto" }}
          >
            {query.isPending && <LinearProgress aria-label={t("attentionBellLoading")} />}
            {query.isError && (
              <CompactAlert severity="error">{t("attentionBellFailed")}</CompactAlert>
            )}
            {query.data && <AttentionList items={visible} onNavigate={() => setAnchor(null)} />}
          </Stack>
          <Stack
            sx={{ px: 2, py: 1, flexShrink: 0, borderTop: "1px solid", borderColor: "divider" }}
          >
            <Button component={Link} href="/admin" size="small" onClick={() => setAnchor(null)}>
              {t("attentionBellShowAll")}
            </Button>
          </Stack>
        </Stack>
      </Popover>
    </>
  );
}
