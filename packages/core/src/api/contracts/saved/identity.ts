import z from "zod/v4";
import {
  isPersistablePlaceId,
  isSavedReference,
  MAX_SAVED_PLACE_IDS,
} from "../../../types/placeIds";

export const savedIdsSchema = z
  .record(z.string(), z.string().min(1).max(198))
  .refine(
    (ids) =>
      Object.keys(ids).length <= MAX_SAVED_PLACE_IDS &&
      Object.entries(ids).every(([scheme, value]) => isSavedReference(scheme, value)),
    "Invalid saved place ids",
  )
  .meta({ maxProperties: MAX_SAVED_PLACE_IDS });

/**
 * A stored place id: `scheme:value` naming a durable record. The session-local
 * schemes (`style-poi`, `saved`, `label`, `coordinate`) are refused; the
 * client sends `null` for them.
 */
export const persistedPlaceIdSchema = z
  .string()
  .max(200)
  .regex(/^(?!(?:style-poi|saved|label|coordinate):)[a-z][a-z0-9-]*:.+$/, "Invalid placeId")
  .refine(isPersistablePlaceId);
