"use client";

import AddIcon from "@mui/icons-material/Add";
import DeleteIcon from "@mui/icons-material/Delete";
import MoreVertIcon from "@mui/icons-material/MoreVert";
import UploadFileIcon from "@mui/icons-material/UploadFile";
import Alert from "@mui/material/Alert";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import IconButton from "@mui/material/IconButton";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import MenuItem from "@mui/material/MenuItem";
import Typography from "@mui/material/Typography";
import type { ReceivedList, SavedList } from "@openmapx/core";
import {
  CALLER_SHOWS_ERRORS,
  useCreateList,
  useReceivedLists,
  useSavedLists,
  useSavedPlacesStore,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import type React from "react";
import { type ReactNode, useRef, useState } from "react";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { EmptyState } from "@/components/ui/EmptyState";
import Menu from "@/components/ui/Menu";
import { QueryState } from "@/components/ui/QueryState";
import { RADIUS } from "@/integration-api/runtime/theme";
import { resolveListIcon } from "@/lib/listIcon";
import { type SavedWriteError, savedWriteError } from "@/lib/savedWriteError";
import { DeleteListDialog } from "./DeleteListDialog";

import { ImportPlacesPicker } from "./ImportPlacesPicker";
import { ListSharingStatus } from "./ListSharingStatus";
import { RemoveAccessDialog } from "./RemoveAccessDialog";
import { useSavedListName } from "./useSavedListName";

export function SavedListsTab() {
  const importInput = useRef<HTMLInputElement>(null);
  const t = useTranslations("saved");

  const resolveListName = useSavedListName();

  const query = useSavedLists();
  const received = useReceivedLists();
  const selectList = useSavedPlacesStore((s) => s.selectList);

  const createListMutation = useCreateList(CALLER_SHOWS_ERRORS);

  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [menuList, setMenuList] = useState<SavedList | ReceivedList | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<SavedList | ReceivedList | null>(null);

  const [createError, setCreateError] = useState<SavedWriteError | null>(null);

  const handleCreate = () => {
    setCreateError(null);
    // List names are unique per account, so a second unnamed list gets a number.
    const taken = new Set(query.data?.map((list) => list.name));
    const base = t("untitledList");
    let name = base;
    for (let suffix = 2; taken.has(name); suffix++) name = `${base} (${suffix})`;
    createListMutation.mutate(
      { name },
      {
        onSuccess: (created) => {
          selectList(created.id);
        },
        onError: (error) => setCreateError(savedWriteError(error)),
      },
    );
  };

  const handleMenuOpen = (e: React.MouseEvent<HTMLElement>, list: SavedList | ReceivedList) => {
    e.stopPropagation();
    setMenuAnchor(e.currentTarget);
    setMenuList(list);
  };

  const handleMenuClose = () => {
    setMenuAnchor(null);
    setMenuList(null);
  };

  const handleDeleteStart = () => {
    setDeleteTarget(menuList);
    handleMenuClose();
  };

  return (
    <Box sx={{ px: 2, py: 1.5 }}>
      <Box sx={{ display: "flex", gap: 1, mb: 1.5 }}>
        <Button
          variant="tonal"
          startIcon={<AddIcon />}
          onClick={handleCreate}
          disabled={!query.data || createListMutation.isPending}
        >
          {t("newList")}
        </Button>
        <Button
          variant="tonal"
          startIcon={<UploadFileIcon />}
          onClick={() => importInput.current?.click()}
        >
          {t("import")}
        </Button>
      </Box>
      <ImportPlacesPicker inputRef={importInput} />
      {createError && (
        <Alert severity="error" sx={{ mb: 1.5 }} onClose={() => setCreateError(null)}>
          {t(createError.key, createError.values)}
        </Alert>
      )}
      <QueryState
        query={query}
        isEmpty={(lists) => !lists.length}
        empty={<EmptyState title={t("emptyLists")} />}
      >
        {(lists) =>
          lists.map((list) => (
            <ListRow
              key={list.id}
              list={list}
              status={<ListSharingStatus listId={list.id} placeCount={list.placeCount} />}
              onOpenMenu={handleMenuOpen}
            />
          ))
        }
      </QueryState>
      {query.data && (
        <QueryState
          query={received}
          loading={<></>}
          isEmpty={(lists) => !lists.length}
          empty={null}
        >
          {(lists) => (
            <>
              <Typography variant="subtitle2" sx={{ mt: 2, px: 1 }}>
                {t("sharedWithMe")}
              </Typography>
              {lists.map((list) => (
                <ListRow
                  key={list.id}
                  list={list}
                  status={
                    <Typography
                      variant="caption"
                      noWrap
                      sx={{ color: "text.secondary", display: "block" }}
                    >
                      {t("sharedBy", { count: list.placeCount, name: list.ownerName })}
                    </Typography>
                  }
                  onOpenMenu={handleMenuOpen}
                />
              ))}
            </>
          )}
        </QueryState>
      )}
      <Menu
        anchorEl={menuAnchor}
        open={Boolean(menuAnchor)}
        onClose={handleMenuClose}
        anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
        transformOrigin={{ vertical: "top", horizontal: "right" }}
      >
        <MenuItem onClick={handleDeleteStart}>
          <ListItemIcon>
            <DeleteIcon fontSize="small" />
          </ListItemIcon>
          <ListItemText>
            {t(menuList && "grantId" in menuList ? "removeSharedList" : "deleteList")}
          </ListItemText>
        </MenuItem>
      </Menu>
      {deleteTarget &&
        ("grantId" in deleteTarget ? (
          <RemoveAccessDialog
            grantId={deleteTarget.grantId}
            title={t("removeSharedListTitle", { name: resolveListName(deleteTarget.name) })}
            message={t("removeSharedListWarning", { name: deleteTarget.ownerName })}
            confirmLabel={t("removeSharedListConfirm")}
            onClose={() => setDeleteTarget(null)}
          />
        ) : (
          <DeleteListDialog list={deleteTarget} onClose={() => setDeleteTarget(null)} />
        ))}
    </Box>
  );
}

/** A list with its icon, name and status. It opens on click; the button holds its menu. */
function ListRow<T extends SavedList | ReceivedList>({
  list,
  status,
  onOpenMenu,
}: {
  list: T;
  status: ReactNode;
  onOpenMenu: (e: React.MouseEvent<HTMLElement>, list: T) => void;
}) {
  const t = useTranslations("saved");
  const name = useSavedListName()(list.name);
  const selectList = useSavedPlacesStore((s) => s.selectList);
  return (
    <Box
      sx={{
        display: "flex",
        alignItems: "center",
        borderRadius: RADIUS.field,
        "&:hover": { bgcolor: "action.hover" },
      }}
    >
      <ClickableRow onClick={() => selectList(list.id)} sx={{ flex: 1, gap: 1.5, py: 1.5, px: 1 }}>
        {/* In a tinted circle, like the other lists' leading icons. */}
        <Box
          sx={{
            width: 40,
            height: 40,
            borderRadius: RADIUS.full,
            bgcolor: "var(--omx-hover-bg)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          {resolveListIcon(list.icon)}
        </Box>

        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography
            variant="body2"
            noWrap
            sx={{
              fontWeight: 500,
            }}
          >
            {name}
          </Typography>
          {status}
        </Box>
      </ClickableRow>
      <IconButton
        size="small"
        aria-label={t("itemOptions", { name })}
        onClick={(e) => onOpenMenu(e, list)}
        sx={{ flexShrink: 0 }}
      >
        <MoreVertIcon fontSize="small" />
      </IconButton>
    </Box>
  );
}
