"use client";

import AutorenewIcon from "@mui/icons-material/Autorenew";
import DeleteIcon from "@mui/icons-material/Delete";
import Box from "@mui/material/Box";
import Chip from "@mui/material/Chip";
import IconButton from "@mui/material/IconButton";
import Typography from "@mui/material/Typography";
import { useShares } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { forwardRef, useState } from "react";
import { useSavedListName } from "@/components/panels/saved/useSavedListName";
import { ShareLinkCreated } from "@/components/share/ShareLinkCreated";
import { SHARE_MODES } from "@/components/share/shareModes";
import { useShareLinkActions } from "@/components/share/useShareLinkActions";
import { EmptyState } from "@/components/ui/EmptyState";
import { QueryState } from "@/components/ui/QueryState";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";

export const SharedLinksSection = forwardRef<HTMLHeadingElement>(
  function SharedLinksSection(_props, headingRef) {
    const t = useTranslations("share");
    const dates = useDateTimeFormat();
    const listName = useSavedListName();
    const query = useShares();
    const [rotated, setRotated] = useState<{ id: string; token: string } | null>(null);
    const { ask, dialog } = useShareLinkActions((id, token) =>
      setRotated((shown) => (token ? { id, token } : shown?.id === id ? null : shown)),
    );

    return (
      <Box>
        <Typography
          ref={headingRef}
          tabIndex={-1}
          variant="subtitle2"
          sx={{ fontWeight: 600, mb: 1.5, outlineOffset: 4 }}
        >
          {t("sharedLinks")}
        </Typography>
        <QueryState
          query={query}
          isEmpty={(shares) => shares.length === 0}
          empty={query.isError ? null : <EmptyState title={t("noSharedLinks")} />}
        >
          {(shares) =>
            shares.map((share) => {
              const name = share.targetType === "list" ? listName(share.label) : share.label;
              const expired =
                share.expiresAt !== null && new Date(share.expiresAt).getTime() <= Date.now();
              return (
                <Box key={share.id} sx={{ py: 1, borderBottom: 1, borderColor: "divider" }}>
                  <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                    <Chip
                      size="small"
                      label={share.targetType === "list" ? t("typeList") : t("typeRoute")}
                    />
                    <Typography sx={{ flex: 1, minWidth: 0 }} noWrap>
                      {name}
                    </Typography>
                    <IconButton
                      size="small"
                      aria-label={t("rotateLink")}
                      onClick={() => ask("rotate", share.id, name)}
                    >
                      <AutorenewIcon fontSize="small" />
                    </IconButton>
                    <IconButton
                      size="small"
                      aria-label={t("revokeLink")}
                      onClick={() => ask("revoke", share.id, name)}
                    >
                      <DeleteIcon fontSize="small" />
                    </IconButton>
                  </Box>
                  <Typography variant="caption" sx={{ color: "text.secondary" }}>
                    {t(SHARE_MODES[share.mode].label)}
                    {" · "}
                    {dates.date(share.createdAt)}
                    {" · "}
                    {expired
                      ? t("expiredBadge")
                      : `${t("expiry")}: ${share.expiresAt ? dates.date(share.expiresAt) : t("expiryNever")}`}
                  </Typography>
                  {rotated?.id === share.id && <ShareLinkCreated token={rotated.token} />}
                </Box>
              );
            })
          }
        </QueryState>
        {dialog}
      </Box>
    );
  },
);
