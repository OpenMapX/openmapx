"use client";

import ClearIcon from "@mui/icons-material/Clear";
import DirectionsCarOutlinedIcon from "@mui/icons-material/DirectionsCarOutlined";
import DirectionsWalkIcon from "@mui/icons-material/DirectionsWalk";
import EditNoteOutlinedIcon from "@mui/icons-material/EditNoteOutlined";
import LocationOnOutlinedIcon from "@mui/icons-material/LocationOnOutlined";
import ScheduleIcon from "@mui/icons-material/Schedule";
import ShareIcon from "@mui/icons-material/Share";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import MenuItem from "@mui/material/MenuItem";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import {
  formatRelativeTime,
  MAX_EXPIRY_AHEAD_MS,
  PANEL,
  type ParkedLocation,
  useClearParkedLocation,
  useDirectionsStore,
  useParkedLocations,
  useParkingStore,
  useSidebarStore,
  useUpdateParkedLocation,
  useVehicles,
} from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useMemo, useState } from "react";
import { BottomNotice } from "@/components/ui/BottomNotice";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { DateTimeField } from "@/components/ui/DateTimeField";
import { useInterval } from "@/hooks/useTimers";
import { ICON_SIZE } from "@/integration-api/runtime/theme";
import { buildLocationShareUrl, shareUrl } from "@/lib/deepLink";
import { LocationCardAction } from "../locationCard";
import { useParkingNoteDraft, useParkingPanelSync } from "./useParkingPanelEffects";

/** How often the countdown re-renders. A parking meter does not need seconds. */
const COUNTDOWN_TICK_MS = 30_000;

/** The expiry field takes a local wall-clock string, not an instant. */
function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const at = new Date(iso);
  const offset = at.getTimezoneOffset() * 60_000;
  return new Date(at.getTime() - offset).toISOString().slice(0, 16);
}

/** A local calendar date as `YYYY-MM-DD`. */
function localDate(at: Date): string {
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
}

/**
 * The dates an expiry may fall on: from today to the last local day whose
 * every minute is within the furthest expiry a parking record accepts, so any
 * time picked on them is kept. Days are local days: one across a
 * daylight-saving change is not 24 hours long.
 */
export function expiryDateRange(now: number): { minDate: string; maxDate: string } {
  const latest = new Date(now + MAX_EXPIRY_AHEAD_MS);
  const last = new Date(latest.getFullYear(), latest.getMonth(), latest.getDate(), 23, 59);
  if (last.getTime() > latest.getTime()) last.setDate(last.getDate() - 1);
  return { minDate: localDate(new Date(now)), maxDate: localDate(last) };
}

function formatRemaining(ms: number, locale: string): string {
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  const unit = (value: number, unit: string) =>
    new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "short" }).format(value);
  return [hours > 0 && unit(hours, "hour"), unit(minutes % 60, "minute")].filter(Boolean).join(" ");
}

interface VehicleAssignment {
  id: string;
  vehicleId: string;
  agreed?: ParkedLocation[];
}

export function ParkingPanelContent() {
  const t = useTranslations("parking");
  const tm = useTranslations("mapContextMenu");
  const locale = useLocale();
  const { data: parked } = useParkedLocations();
  const { data: vehicles } = useVehicles();
  const selectedId = useParkingStore((s) => s.selectedParkedId);
  const picking = useParkingStore((s) => s.picking);
  const pickedCoords = useParkingStore((s) => s.pickedCoords);
  const update = useUpdateParkedLocation();
  const clear = useClearParkedLocation();

  const record = useMemo(
    () => (selectedId === null ? parked?.[0] : parked?.find((p) => p.id === selectedId)),
    [parked, selectedId],
  );

  const [toast, setToast] = useState<string | null>(null);
  const [replacing, setReplacing] = useState<VehicleAssignment | null>(null);
  const [tick, setTick] = useState(() => Date.now());
  const recordId = record?.id ?? null;
  const storedNote = record?.note ?? "";

  const { noteDraft, commitNote, cancelPendingNote, onNoteFocus, onNoteBlur } = useParkingNoteDraft(
    recordId,
    storedNote,
    update.mutate,
  );

  useInterval(() => setTick(Date.now()), COUNTDOWN_TICK_MS);

  useParkingPanelSync({
    hasLoadedParked: parked !== undefined,
    recordId,
    pickedCoords,
    onUpdateLocation: update.mutate,
  });

  if (!record) return null;
  const address = record.address;

  const vehicle = vehicles?.find((v) => v.id === record.vehicleId) ?? null;
  const severalVehicles = vehicles !== undefined && vehicles.length > 1;
  const expiresMs = record.expiresAt ? Date.parse(record.expiresAt) : null;
  const remaining = expiresMs === null ? null : expiresMs - tick;

  const handleReturnToVehicle = () => {
    // An empty origin asks the planner for a fresh fix when it opens.
    useDirectionsStore.getState().openJourney({
      mode: "walking",
      waypoints: [
        { coords: null, label: "" },
        { coords: [record.lng, record.lat], label: address ?? t("title") },
      ],
    });
    useSidebarStore.getState().openSidebar(PANEL.DIRECTIONS);
  };

  const handleShare = async () => {
    const url = buildLocationShareUrl(window.location.href, {
      id: `parked-${record.id}`,
      coordinates: [record.lng, record.lat],
      name: t("title"),
    });
    const result = await shareUrl({ url, title: t("title") });
    if (result === "unavailable") setToast(tm("shareFailed"));
    else if (result === "copied") setToast(tm("linkCopied"));
  };

  // A vehicle that has a spot keeps it until the person agrees to replace that one.
  const assignVehicle = (assignment: VehicleAssignment) =>
    update.mutate(assignment, {
      onSuccess: (saved) => {
        if (!saved.ok) setReplacing({ ...assignment, agreed: saved.asked });
      },
    });
  const replacingName = vehicles?.find((v) => v.id === replacing?.vehicleId)?.name;

  const handleClear = () => {
    // The record is going away; a note for it would only be written to nothing.
    cancelPendingNote();
    clear.mutate(record.id);
    useSidebarStore.getState().closeAll();
  };

  return (
    <Box sx={{ px: 2, py: 2, display: "flex", flexDirection: "column", gap: 1.5 }}>
      <Box>
        <Typography variant="h6" sx={{ fontWeight: 600 }}>
          {t("title")}
        </Typography>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {t("savedWhen", { when: formatRelativeTime(Date.parse(record.savedAt), { locale }) })}
        </Typography>
        {vehicle && !severalVehicles && (
          <Chip size="small" sx={{ mt: 0.5 }} label={t("forVehicle", { name: vehicle.name })} />
        )}
      </Box>

      <Box sx={{ display: "flex", gap: 1, overflowX: "auto", scrollbarWidth: "none" }}>
        <LocationCardAction
          primary
          icon={<DirectionsWalkIcon />}
          label={t("returnToVehicle")}
          onClick={handleReturnToVehicle}
        />
        <LocationCardAction
          icon={<ShareIcon />}
          label={t("share")}
          onClick={() => void handleShare()}
        />
        <LocationCardAction icon={<ClearIcon />} label={t("clear")} onClick={handleClear} />
      </Box>

      <DetailRow icon={<LocationOnOutlinedIcon />}>
        {address && <Typography>{address}</Typography>}
        <Button
          size="small"
          onClick={() => useParkingStore.getState().setPicking(true)}
          disabled={picking}
          sx={{ ml: -1, px: 1 }}
        >
          {t("changeLocation")}
        </Button>
        {picking && (
          <Typography
            variant="caption"
            role="status"
            sx={{ color: "text.secondary", display: "block" }}
          >
            {t("pickOnMap")}
          </Typography>
        )}
      </DetailRow>

      {severalVehicles && (
        <DetailRow icon={<DirectionsCarOutlinedIcon />}>
          <TextField
            select
            size="small"
            fullWidth
            label={t("vehicle")}
            value={vehicle?.id ?? ""}
            onChange={(e) => assignVehicle({ id: record.id, vehicleId: e.target.value })}
          >
            {vehicles.map((option) => (
              <MenuItem key={option.id} value={option.id}>
                {option.name}
              </MenuItem>
            ))}
          </TextField>
        </DetailRow>
      )}

      <DetailRow icon={<EditNoteOutlinedIcon />}>
        <TextField
          size="small"
          fullWidth
          label={t("note")}
          placeholder={t("notePlaceholder")}
          value={noteDraft}
          onChange={(e) => commitNote(record.id, e.target.value)}
          onFocus={onNoteFocus}
          onBlur={onNoteBlur}
        />
      </DetailRow>

      <DetailRow icon={<ScheduleIcon />}>
        <Box sx={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 1 }}>
          <DateTimeField
            label={t("expires")}
            dateLabel={t("expires")}
            value={toLocalInput(record.expiresAt)}
            {...expiryDateRange(tick)}
            clearable
            onChange={(next) =>
              update.mutate({
                id: record.id,
                expiresAt: next === "" ? null : new Date(next).toISOString(),
              })
            }
          />
          {remaining !== null &&
            (remaining <= 0 ? (
              <Chip size="small" color="error" label={t("expired")} />
            ) : (
              <Chip
                size="small"
                label={t("timeLeft", { duration: formatRemaining(remaining, locale) })}
              />
            ))}
        </Box>
      </DetailRow>

      {replacing && replacingName && (
        <ConfirmDialog
          open
          title={t("replaceTitle", { name: replacingName })}
          message={t("replaceWarning")}
          confirmColor="error"
          confirmLabel={t("replace")}
          onCancel={() => setReplacing(null)}
          onConfirm={() => {
            setReplacing(null);
            assignVehicle(replacing);
          }}
        />
      )}
      <BottomNotice
        open={toast !== null}
        message={toast}
        autoHideDuration={2500}
        onClose={() => setToast(null)}
      />
    </Box>
  );
}

/** A detail of the parked spot, behind an icon in the place rows' column. */
function DetailRow({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <Box sx={{ display: "flex", gap: 2, alignItems: "flex-start" }}>
      <Box
        sx={{
          display: "flex",
          color: "text.secondary",
          pt: 0.75,
          "& svg": { fontSize: ICON_SIZE.header },
        }}
      >
        {icon}
      </Box>
      <Box sx={{ flex: 1, minWidth: 0 }}>{children}</Box>
    </Box>
  );
}
