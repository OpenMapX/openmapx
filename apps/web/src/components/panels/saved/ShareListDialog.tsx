"use client";

import AutorenewIcon from "@mui/icons-material/Autorenew";
import DeleteIcon from "@mui/icons-material/Delete";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Divider from "@mui/material/Divider";
import IconButton from "@mui/material/IconButton";
import MenuItem from "@mui/material/MenuItem";
import TextField from "@mui/material/TextField";
import ToggleButton from "@mui/material/ToggleButton";
import ToggleButtonGroup from "@mui/material/ToggleButtonGroup";
import Typography from "@mui/material/Typography";
import {
  CALLER_SHOWS_ERRORS,
  type ListGrant,
  type OwnerShare,
  useCreateShare,
  useListGrants,
  useShares,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ShareLinkCreated } from "@/components/share/ShareLinkCreated";
import { SHARE_MODES } from "@/components/share/shareModes";
import { useShareLinkActions } from "@/components/share/useShareLinkActions";
import Dialog from "@/components/ui/Dialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { QueryState } from "@/components/ui/QueryState";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import { RemoveAccessDialog } from "./RemoveAccessDialog";

const EXPIRY_OPTIONS = [
  { value: 0, key: "expiryNever" },
  { value: 1, key: "expiryDay" },
  { value: 7, key: "expiryWeek" },
  { value: 30, key: "expiryMonth" },
] as const;

interface Props {
  open: boolean;
  listId: string;
  listName: string;
  onClose: () => void;
}

export function ShareListDialog({ open, listId, listName, onClose }: Props) {
  const t = useTranslations("share");
  const tCommon = useTranslations("common");
  const dates = useDateTimeFormat();
  const [mode, setMode] = useState<OwnerShare["mode"]>("live");
  const publicExpiry = useState(0);
  const invitationExpiry = useState(7);
  const [expiresInDays, setExpiresInDays] = mode === "invite" ? invitationExpiry : publicExpiry;
  /** The link just made; its address is shown only once, below the type that describes it. */
  const [minted, setMinted] = useState<{ id: string; token: string } | null>(null);
  const [error, setError] = useState(false);
  const [removing, setRemoving] = useState<ListGrant | null>(null);

  const shares = useShares(open);
  const grants = useListGrants(open);
  const createShare = useCreateShare(CALLER_SHOWS_ERRORS);
  const showMinted = (share: Pick<OwnerShare, "id" | "mode">, token: string) => {
    setMode(share.mode);
    setMinted({ id: share.id, token });
  };
  const { ask, dialog } = useShareLinkActions((id, token) => {
    const share = shares.data?.find((row) => row.id === id);
    if (token && share) showMinted(share, token);
    else setMinted((shown) => (shown?.id === id ? null : shown));
  });

  const listShares = shares.data?.filter((s) => s.targetId === listId);
  const listGrants = grants.data?.filter((grant) => grant.listId === listId) ?? [];

  const handleCreate = () => {
    setError(false);
    createShare.mutate(
      {
        targetType: "list",
        targetId: listId,
        mode,
        ...(expiresInDays > 0 ? { expiresInDays } : {}),
      },
      {
        onSuccess: (result) => showMinted(result.share, result.token),
        onError: () => setError(true),
      },
    );
  };

  const handleClose = () => {
    setMinted(null);
    setError(false);
    onClose();
  };

  return (
    <Dialog open={open} onClose={handleClose} fullWidth maxWidth="xs">
      <DialogTitle>
        {t("shareList")}: {listName}
      </DialogTitle>
      <DialogContent>
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          {t("linkMode")}
        </Typography>
        <ToggleButtonGroup
          exclusive
          fullWidth
          size="small"
          aria-label={t("linkMode")}
          value={mode}
          onChange={(_e, value) => {
            if (!value) return;
            setMode(value);
            setMinted(null);
          }}
          sx={{ mb: 0.5, "& .MuiToggleButton-root": { px: 0.5 } }}
        >
          {Object.entries(SHARE_MODES).map(([value, { label }]) => (
            <ToggleButton key={value} value={value}>
              {t(label)}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
        <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mb: 1.5 }}>
          {t(SHARE_MODES[mode].hint)}
        </Typography>
        <TextField
          select
          fullWidth
          size="small"
          label={t("expiry")}
          value={expiresInDays}
          onChange={(e) => setExpiresInDays(Number(e.target.value))}
        >
          {EXPIRY_OPTIONS.map((option) => (
            <MenuItem key={option.value} value={option.value}>
              {t(option.key)}
            </MenuItem>
          ))}
        </TextField>
        <Button
          fullWidth
          variant="contained"
          onClick={handleCreate}
          disabled={createShare.isPending}
          sx={{ mt: 1.5 }}
        >
          {t("createLink")}
        </Button>
        {error && (
          <Typography variant="caption" sx={{ color: "error.main", display: "block", mt: 0.5 }}>
            {t("createFailed")}
          </Typography>
        )}
        {minted && <ShareLinkCreated token={minted.token} />}

        <Divider sx={{ my: 2 }} />
        <Typography variant="subtitle2">{t("activeLinks")}</Typography>
        <QueryState
          query={shares}
          isEmpty={() => listShares?.length === 0}
          empty={
            !shares.isError && !shares.isFetching && !minted && <EmptyState title={t("noLinks")} />
          }
        >
          {() =>
            listShares?.map((shareRow) => {
              const expired =
                shareRow.expiresAt !== null && new Date(shareRow.expiresAt).getTime() <= Date.now();
              return (
                <Box
                  key={shareRow.id}
                  sx={{ display: "flex", alignItems: "center", gap: 1, py: 0.5 }}
                >
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography variant="body2" noWrap>
                      {t(SHARE_MODES[shareRow.mode].label)}
                      {expired && ` (${t("expiredBadge")})`}
                    </Typography>
                    <Typography variant="caption" sx={{ color: "text.secondary" }}>
                      {dates.date(shareRow.createdAt)}
                    </Typography>
                  </Box>
                  <IconButton
                    size="small"
                    aria-label={t("rotateLink")}
                    onClick={() => ask("rotate", shareRow.id, listName)}
                  >
                    <AutorenewIcon fontSize="small" />
                  </IconButton>
                  <IconButton
                    size="small"
                    aria-label={t("revokeLink")}
                    onClick={() => ask("revoke", shareRow.id, listName)}
                  >
                    <DeleteIcon fontSize="small" />
                  </IconButton>
                </Box>
              );
            })
          }
        </QueryState>
        {listGrants.length > 0 && (
          <>
            <Typography variant="subtitle2" sx={{ mt: 2 }}>
              {t("peopleWithAccess")}
            </Typography>
            {listGrants.map((grant) => (
              <Box key={grant.id} sx={{ display: "flex", alignItems: "center", gap: 1, py: 0.5 }}>
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography variant="body2" noWrap>
                    {grant.recipientName}
                  </Typography>
                  <Typography variant="caption" sx={{ color: "text.secondary" }}>
                    {dates.date(grant.createdAt)}
                  </Typography>
                </Box>
                <IconButton
                  size="small"
                  aria-label={t("removeAccessOf", { name: grant.recipientName })}
                  onClick={() => setRemoving(grant)}
                >
                  <DeleteIcon fontSize="small" />
                </IconButton>
              </Box>
            ))}
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={handleClose}>{tCommon("close")}</Button>
      </DialogActions>
      {dialog}
      {removing && (
        <RemoveAccessDialog
          grantId={removing.id}
          title={t("removeAccessTitle", { name: removing.recipientName })}
          message={t("removeAccessWarning")}
          confirmLabel={t("removeAccess")}
          onClose={() => setRemoving(null)}
        />
      )}
    </Dialog>
  );
}
