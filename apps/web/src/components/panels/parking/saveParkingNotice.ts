import type { SaveParkingResult } from "./useSaveParking";

/** The `parking` text that says how saving went. Someone who cancelled needs none. */
export const SAVE_PARKING_NOTICE = {
  saved: "savedToast",
  cancelled: null,
  unavailable: "locationUnavailable",
  failed: "locationUnavailable",
} as const satisfies Record<SaveParkingResult, string | null>;
