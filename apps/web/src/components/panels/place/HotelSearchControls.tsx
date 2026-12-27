"use client";
import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { earliestCheckOut, useHotelSearchStore } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useShallow } from "zustand/react/shallow";
import { Stepper } from "@/components/ui/Stepper";
import { useDateInput } from "@/components/ui/useDateInput";
import { BRAND, RADIUS } from "@/integration-api/runtime/theme";
import { useEnsureHotelSearchDefaults } from "./useEnsureHotelSearchDefaults";

const inputSx = {
  border: "1px solid",
  borderColor: "divider",
  borderRadius: RADIUS.card,
  bgcolor: "background.paper",
  color: "text.primary",
  typography: "body2",
  px: 1.25,
  py: 1,
  width: "100%",
  fontFamily: "inherit",
  "&:focus": { outline: "none", borderColor: BRAND },
} as const;

/**
 * Check-in/check-out + occupancy controls, bound to the shared
 * useHotelSearchStore so the Overview block and Prices tab stay in sync.
 * Date inputs mirror FlightPanel's native date controls.
 */
export function HotelSearchControls() {
  const t = useTranslations("place");
  const { checkIn, checkOut, adults, rooms, setCheckIn, setCheckOut, setAdults, setRooms } =
    useHotelSearchStore(
      useShallow((s) => ({
        checkIn: s.checkIn,
        checkOut: s.checkOut,
        adults: s.adults,
        rooms: s.rooms,
        setCheckIn: s.setCheckIn,
        setCheckOut: s.setCheckOut,
        setAdults: s.setAdults,
        setRooms: s.setRooms,
      })),
    );

  useEnsureHotelSearchDefaults();

  // "Today" floor for the date pickers, computed in LOCAL time to match the
  // store's defaultHotelDates/ymd. (toISOString() is UTC, which would set min to
  // tomorrow for evening users in the Americas and reject the local-today default.)
  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  // The store moves the check-out along when the check-in reaches it.
  const checkInInput = useDateInput({ value: checkIn, min: todayStr, onAccept: setCheckIn });
  const checkOutInput = useDateInput({
    value: checkOut,
    min: earliestCheckOut(checkIn || todayStr),
    onAccept: setCheckOut,
  });

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 1.25 }}>
      <Box sx={{ display: "flex", gap: 1 }}>
        <Box sx={{ flex: 1, display: "flex", flexDirection: "column", gap: 0.5 }}>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {t("checkIn")}
          </Typography>
          <Box
            component="input"
            type="date"
            aria-label={t("checkIn")}
            {...checkInInput}
            sx={inputSx}
          />
        </Box>
        <Box sx={{ flex: 1, display: "flex", flexDirection: "column", gap: 0.5 }}>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            {t("checkOut")}
          </Typography>
          <Box
            component="input"
            type="date"
            aria-label={t("checkOut")}
            {...checkOutInput}
            sx={inputSx}
          />
        </Box>
      </Box>
      <Stepper label={t("guests")} value={adults} min={1} max={16} onChange={setAdults} />
      <Stepper label={t("rooms")} value={rooms} min={1} max={8} onChange={setRooms} />
    </Box>
  );
}
