"use client";

import DeleteIcon from "@mui/icons-material/Delete";
import DownloadIcon from "@mui/icons-material/Download";
import EditNoteOutlinedIcon from "@mui/icons-material/EditNoteOutlined";
import EditOutlinedIcon from "@mui/icons-material/EditOutlined";
import MoreVertIcon from "@mui/icons-material/MoreVert";
import ShareIcon from "@mui/icons-material/Share";
import UploadFileIcon from "@mui/icons-material/UploadFile";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Divider from "@mui/material/Divider";
import IconButton from "@mui/material/IconButton";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import MenuItem from "@mui/material/MenuItem";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import type { SavedPlace } from "@openmapx/core";
import {
  CALLER_SHOWS_ERRORS,
  isSystemSavedList,
  MAX_SAVED_NAME_LENGTH,
  useSavedListPlaces,
  useSavedLists,
  useSavedPlacesStore,
  useUpdateList,
  useUpdatePlace,
} from "@openmapx/core";
import { useTranslations } from "next-intl";
import type React from "react";
import { type ComponentProps, type ComponentType, lazy, Suspense, useRef, useState } from "react";
import { AttributionDetailsGroup } from "@/components/ui/AttributionDetailsGroup";
import { BottomNotice } from "@/components/ui/BottomNotice";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { EmptyState } from "@/components/ui/EmptyState";
import Menu from "@/components/ui/Menu";
import Popover from "@/components/ui/Popover";
import { QueryState } from "@/components/ui/QueryState";
import { useMap } from "@/integration-api/map/MapContext";
import { RADIUS } from "@/integration-api/runtime/theme";
import { exportSavedList } from "@/lib/exportSavedList";
import { resolveListIcon } from "@/lib/listIcon";
import { openSavedPlace } from "@/lib/openSavedPlace";
import { savedWriteError } from "@/lib/savedWriteError";
import { DeleteListDialog } from "./DeleteListDialog";
import { ImportPlacesPicker } from "./ImportPlacesPicker";
import type { ListIconPicker as ListIconPickerComponent } from "./ListIconPicker";
import { ListSharingStatus } from "./ListSharingStatus";
import { SavedListRows } from "./SavedListRows";
import { ShareListDialog } from "./ShareListDialog";
import { useSavedListName } from "./useSavedListName";

// A chunk that fails to load renders nothing instead of taking the panel down.
const ListIconPicker = lazy<ComponentType<ComponentProps<typeof ListIconPickerComponent>>>(() =>
  import("./ListIconPicker").then(
    (m) => ({ default: m.ListIconPicker }),
    () => ({ default: () => null }),
  ),
);
/** The picker's own size, so the popover is placed right before it has loaded. */
const ICON_PICKER_SIZE = { width: 352, height: 435 };

export const iconTileSx = {
  mt: 0.5,
  width: 40,
  height: 40,
  borderRadius: RADIUS.field,
  bgcolor: "action.hover",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  flexShrink: 0,
} as const;

export function SavedListDetail() {
  const importInput = useRef<HTMLInputElement>(null);
  const t = useTranslations("saved");
  const tCommon = useTranslations("common");

  const resolveListName = useSavedListName();

  const selectedListId = useSavedPlacesStore((s) => s.selectedListId);
  const clearSelectedList = useSavedPlacesStore((s) => s.clearSelectedList);
  const { flyTo } = useMap();

  const listsQuery = useSavedLists();
  const placesQuery = useSavedListPlaces(selectedListId);

  const updateListMutation = useUpdateList();
  const renameListMutation = useUpdateList(CALLER_SHOWS_ERRORS);

  const updatePlaceMutation = useUpdatePlace();

  const list = listsQuery.data?.find((l) => l.id === selectedListId);

  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [nameValue, setNameValue] = useState(list ? resolveListName(list.name) : "");
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [iconAnchor, setIconAnchor] = useState<HTMLElement | null>(null);
  // Each open or edit creates a new snapshot; a save may close only the snapshot it submitted.
  const [noteEdit, setNoteEdit] = useState<{ placeId: string; value: string } | null>(null);
  // The place whose note edit was left with Escape: its button takes the focus back.
  const [noteLeftId, setNoteLeftId] = useState<string | null>(null);
  const [snackbarOpen, setSnackbarOpen] = useState(false);
  const [snackbarMessage, setSnackbarMessage] = useState(tCommon("copied"));
  const [shareDialogOpen, setShareDialogOpen] = useState(false);

  const handleMenuOpen = (e: React.MouseEvent<HTMLElement>) => {
    setMenuAnchor(e.currentTarget);
  };

  const handleMenuClose = () => {
    setMenuAnchor(null);
  };

  const handleNameFocus = () => {
    setNameValue(list ? resolveListName(list.name) : "");
    setEditingName(true);
  };

  const handleNameBlur = () => {
    if (!selectedListId || !list) return;
    const trimmed = nameValue.trim();
    const currentDisplay = resolveListName(list.name);
    if (trimmed && trimmed !== currentDisplay) {
      renameListMutation.mutate(
        { id: selectedListId, name: trimmed },
        {
          onError: (error) => {
            const reason = savedWriteError(error);
            setSnackbarMessage(t(reason.key, reason.values));
            setSnackbarOpen(true);
          },
        },
      );
    }
    setEditingName(false);
  };

  const handleNameKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      (e.target as HTMLInputElement).blur();
    }
  };

  const handleDeleteStart = () => {
    setDeleteDialogOpen(true);
    handleMenuClose();
  };

  const handlePlaceClick = (place: SavedPlace) => openSavedPlace(place, flyTo);

  const handleAddNoteClick = (e: React.MouseEvent, place: SavedPlace) => {
    e.stopPropagation();
    setNoteEdit({ placeId: place.id, value: place.note ?? "" });
    setNoteLeftId(null);
  };

  const handleNoteSubmit = () => {
    if (!noteEdit) return;
    const submitted = noteEdit;
    const trimmed = submitted.value.trim();
    updatePlaceMutation.mutate(
      { id: submitted.placeId, note: trimmed || null },
      { onSuccess: () => setNoteEdit((current) => (current === submitted ? null : current)) },
    );
  };

  const handleNoteKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      // The key belongs to the input method, for example to confirm a word; the panel ignores it too.
      e.stopPropagation();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleNoteSubmit();
    } else if (e.key === "Escape") {
      // Ends the edit only; the panel stays open.
      e.preventDefault();
      setNoteEdit(null);
      setNoteLeftId(noteEdit?.placeId ?? null);
    }
  };

  if (!list) {
    return (
      <QueryState query={listsQuery}>
        {() => <EmptyState title={t("listUnavailable")} />}
      </QueryState>
    );
  }

  const isDefault = isSystemSavedList(list.name);

  const handleIconSelect = (emoji: string) => {
    if (!selectedListId) return;
    updateListMutation.mutate({ id: selectedListId, icon: emoji });
    setIconAnchor(null);
  };

  const handleIconClear = () => {
    if (!selectedListId) return;
    updateListMutation.mutate({ id: selectedListId, icon: null });
    setIconAnchor(null);
  };

  const handleShare = () => setShareDialogOpen(true);

  const handleExport = async (format: "gpx" | "geojson" | "kml") => {
    handleMenuClose();
    if (!list) return;
    const ext = format === "geojson" ? "geojson" : format;
    try {
      await exportSavedList(list.id, format, `${resolveListName(list.name)}.${ext}`);
    } catch {
      setSnackbarMessage(t("exportFailed"));
      setSnackbarOpen(true);
    }
  };

  const detail = (
    <Box>
      <Box sx={{ px: 2, pb: 2 }}>
        <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1.5 }}>
          {isDefault ? (
            <Box sx={iconTileSx}>{resolveListIcon(list.icon, 28)}</Box>
          ) : (
            <ClickableRow
              aria-label={t("changeIcon")}
              onClick={(e) => setIconAnchor(e.currentTarget)}
              sx={{
                ...iconTileSx,
                justifyContent: "center",
                "&:hover": { bgcolor: "action.selected" },
              }}
            >
              {resolveListIcon(list.icon, 28)}
            </ClickableRow>
          )}
          <Box sx={{ flex: 1, minWidth: 0 }}>
            {isDefault ? (
              <Typography
                variant="h6"
                sx={{
                  fontWeight: 600,
                  py: 0.5,
                }}
              >
                {resolveListName(list.name)}
              </Typography>
            ) : (
              <>
                <TextField
                  fullWidth
                  variant="standard"
                  value={editingName ? nameValue : resolveListName(list.name)}
                  onChange={(e) => setNameValue(e.target.value)}
                  onFocus={handleNameFocus}
                  onBlur={handleNameBlur}
                  onKeyDown={handleNameKeyDown}
                  slotProps={{
                    htmlInput: {
                      maxLength: MAX_SAVED_NAME_LENGTH,
                      "aria-label": t("importListName"),
                    },
                    input: {
                      disableUnderline: true,
                      sx: {
                        typography: "h6",
                        px: 1,
                        py: 0.5,
                        borderRadius: RADIUS.field,
                        "&:hover": { bgcolor: "action.hover" },
                        "&.Mui-focused": { bgcolor: "action.hover" },
                      },
                    },
                  }}
                />
                {editingName && (
                  <Typography
                    variant="caption"
                    sx={{
                      color: "text.secondary",
                      mt: 0.25,
                      display: "block",
                      textAlign: "right",
                    }}
                  >
                    {nameValue.length}/{MAX_SAVED_NAME_LENGTH}
                  </Typography>
                )}
              </>
            )}
          </Box>
          <IconButton
            size="small"
            aria-label={t("itemOptions", { name: resolveListName(list.name) })}
            onClick={handleMenuOpen}
            sx={{ mt: 0.5 }}
          >
            <MoreVertIcon />
          </IconButton>
        </Box>

        <Box sx={{ mt: 0.5 }}>
          <ListSharingStatus listId={list.id} placeCount={list.placeCount} />
        </Box>

        <Box sx={{ display: "flex", gap: 1, mt: 1.5 }}>
          <Button startIcon={<ShareIcon fontSize="small" />} onClick={handleShare} variant="tonal">
            {t("share")}
          </Button>
        </Box>
      </Box>
      <Divider />
      <QueryState
        query={placesQuery}
        isEmpty={(places) => !places.length}
        empty={<EmptyState title={t("places", { count: 0 })} />}
      >
        {(places) => (
          <AttributionDetailsGroup placement="footer">
            <SavedListRows
              places={places}
              onSelect={handlePlaceClick}
              renderNote={(place) =>
                noteEdit?.placeId === place.id ? (
                  <TextField
                    fullWidth
                    multiline
                    maxRows={8}
                    size="small"
                    placeholder={t("note")}
                    value={noteEdit.value}
                    onChange={(e) => {
                      const value = e.target.value;
                      setNoteEdit((current) => current && { ...current, value });
                    }}
                    onBlur={handleNoteSubmit}
                    onKeyDown={handleNoteKeyDown}
                    autoFocus
                    sx={{ mt: 0.5 }}
                  />
                ) : place.note ? (
                  <Box sx={{ display: "flex", alignItems: "flex-start", gap: 0.5 }}>
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.secondary",
                        flex: 1,
                        minWidth: 0,
                        pt: 0.25,
                        whiteSpace: "pre-wrap",
                        overflowWrap: "anywhere",
                      }}
                    >
                      {place.note}
                    </Typography>
                    <IconButton
                      size="small"
                      aria-label={t("editNote")}
                      autoFocus={noteLeftId === place.id}
                      onClick={(e) => handleAddNoteClick(e, place)}
                    >
                      <EditOutlinedIcon fontSize="inline" />
                    </IconButton>
                  </Box>
                ) : (
                  <Button
                    size="small"
                    startIcon={<EditNoteOutlinedIcon />}
                    autoFocus={noteLeftId === place.id}
                    onClick={(e) => handleAddNoteClick(e, place)}
                    sx={{ ml: -1 }}
                  >
                    {t("addNote")}
                  </Button>
                )
              }
            />
          </AttributionDetailsGroup>
        )}
      </QueryState>
      <Menu
        anchorEl={menuAnchor}
        open={Boolean(menuAnchor)}
        onClose={handleMenuClose}
        anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
        transformOrigin={{ vertical: "top", horizontal: "right" }}
      >
        {!isDefault && list.icon && list.icon.charCodeAt(0) > 127 && (
          <MenuItem
            onClick={() => {
              handleIconClear();
              handleMenuClose();
            }}
          >
            <ListItemText>{t("removeIcon")}</ListItemText>
          </MenuItem>
        )}
        <MenuItem
          onClick={() => {
            handleMenuClose();
            importInput.current?.click();
          }}
        >
          <ListItemIcon>
            <UploadFileIcon fontSize="small" />
          </ListItemIcon>
          <ListItemText>{t("importPlaces")}</ListItemText>
        </MenuItem>
        <MenuItem onClick={() => handleExport("gpx")}>
          <ListItemIcon>
            <DownloadIcon fontSize="small" />
          </ListItemIcon>
          <ListItemText>{t("exportAsGpx")}</ListItemText>
        </MenuItem>
        <MenuItem onClick={() => handleExport("geojson")}>
          <ListItemIcon>
            <DownloadIcon fontSize="small" />
          </ListItemIcon>
          <ListItemText>{t("exportAsGeoJson")}</ListItemText>
        </MenuItem>
        <MenuItem onClick={() => handleExport("kml")}>
          <ListItemIcon>
            <DownloadIcon fontSize="small" />
          </ListItemIcon>
          <ListItemText>{t("exportAsKml")}</ListItemText>
        </MenuItem>
        <MenuItem onClick={handleDeleteStart}>
          <ListItemIcon>
            <DeleteIcon fontSize="small" />
          </ListItemIcon>
          <ListItemText>{t("deleteList")}</ListItemText>
        </MenuItem>
      </Menu>
      <ImportPlacesPicker inputRef={importInput} targetListId={selectedListId || undefined} />
      <Popover
        open={Boolean(iconAnchor)}
        anchorEl={iconAnchor}
        onClose={() => setIconAnchor(null)}
        anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
        transformOrigin={{ vertical: "top", horizontal: "left" }}
        disableEnforceFocus
        slotProps={{ paper: { sx: { overflow: "hidden" } } }}
      >
        <Suspense fallback={<Box sx={ICON_PICKER_SIZE} />}>
          <ListIconPicker onSelect={handleIconSelect} />
        </Suspense>
      </Popover>
      {deleteDialogOpen && (
        <DeleteListDialog
          list={list}
          onClose={() => setDeleteDialogOpen(false)}
          onDeleted={clearSelectedList}
        />
      )}
      <BottomNotice
        open={snackbarOpen}
        autoHideDuration={2500}
        onClose={() => setSnackbarOpen(false)}
        message={snackbarMessage}
      />
      {selectedListId && (
        <ShareListDialog
          open={shareDialogOpen}
          listId={selectedListId}
          listName={resolveListName(list.name)}
          onClose={() => setShareDialogOpen(false)}
        />
      )}
    </Box>
  );
  return <QueryState query={listsQuery}>{() => detail}</QueryState>;
}
