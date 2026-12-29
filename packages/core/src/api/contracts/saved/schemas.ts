import { licensingSchema } from "@openmapx/extension-contracts/licensing-schema";
import z from "zod/v4";
import { journeyIntentSchema } from "../../../routing/journeyIntent";

export type { JourneyIntent } from "../../../routing/journeyIntent";

import { parseSavedPlaceContributors } from "../../../saved-place-contributors";
import { SAVED_EXPORT_FORMATS } from "../../../saved-place-export";

import {
  isPersistablePlaceId,
  MAX_PERSISTED_PLACE_ID_LENGTH,
  MAX_SAVED_PLACE_IDS,
} from "../../../types/placeIds";
import { MAX_SAVED_IMPORT_PLACES, MAX_SAVED_NAME_LENGTH } from "../../../utils/savedLists";

import { persistedPlaceIdSchema, savedIdsSchema } from "./identity";

export { persistedPlaceIdSchema, savedIdsSchema };

const id = z.uuid();
const timestamp = z.iso.datetime({ offset: true });
const latitude = z.number().min(-90).max(90);
const longitude = z.number().min(-180).max(180);
const integer = z.number().int().min(-2147483648).max(2147483647);
const receipt = z.strictObject({
  sourceId: z.string().min(1),
  name: z.string().min(1),
  url: z.string().optional(),
  licensing: licensingSchema.optional(),
  attributionText: z.string().optional(),
  publisher: z.strictObject({ name: z.string(), url: z.string().optional() }).optional(),
  retrievedAt: z.string().optional(),
  notes: z.string().optional(),
  modified: z.literal(true).optional(),
});
/** Explicit wire structure plus the established semantic/byte-budget boundary. */
export const savedFieldContributorsSchema = z
  .strictObject({
    name: z.array(receipt).max(32).readonly().optional(),
    address: z.array(receipt).max(32).readonly().optional(),
    lat: z.array(receipt).max(32).readonly().optional(),
    lng: z.array(receipt).max(32).readonly().optional(),
  })
  .refine((value) => parseSavedPlaceContributors(value) !== undefined, "Invalid fieldContributors");
const captured = savedFieldContributorsSchema.nullable().optional();
export const savedJourneyNameSchema = z.strictObject({
  name: z.string().trim().min(1).max(MAX_SAVED_NAME_LENGTH),
});
export const savedCreateJourneySchema = savedJourneyNameSchema.extend({
  intent: journeyIntentSchema.refine(
    (value) => new TextEncoder().encode(JSON.stringify(value)).length <= 12 * 1024,
  ),
});
export const unavailableJourneySchema = z.strictObject({
  id,
  state: z.enum(["unsupported", "unreadable"]),
});
export type UnavailableJourney = z.infer<typeof unavailableJourneySchema>;
export const savedJourneysResponseSchema = z
  .strictObject({
    journeys: z.array(
      savedCreateJourneySchema.extend({ id, createdAt: timestamp, updatedAt: timestamp }),
    ),
    // An older server supplies neither. Its visible count is only a lower bound.
    unavailable: z.array(unavailableJourneySchema).optional(),
    totalCount: z.number().int().nonnegative().safe().optional(),
  })
  .refine(({ journeys, unavailable, totalCount }) =>
    unavailable === undefined
      ? totalCount === undefined
      : totalCount === journeys.length + unavailable.length,
  );
export const savedListSchema = z.strictObject({
  id,
  name: z.string(),
  icon: z.string().nullable(),
  isPrivate: z.boolean(),
  sortOrder: integer,
  placeCount: z.number().int().nonnegative().safe(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
const location = {
  name: z.string(),
  address: z.string().nullable(),
  lat: latitude,
  lng: longitude,
  placeId: z.string().nullable(),
  fieldContributors: captured,
  ids: savedIdsSchema.nullable().optional(),
};
export const savedPlaceSchema = z.strictObject({
  id,
  listId: id,
  ...location,
  note: z.string().nullable(),
  sortOrder: integer,
  createdAt: timestamp,
});
export const labeledPlaceSchema = z.strictObject({
  id,
  label: z.string(),
  icon: z.string().nullable(),
  ...location,
});
export const savedListCreatedSchema = savedListSchema.pick({
  id: true,
  name: true,
  icon: true,
  isPrivate: true,
});
export const savedPlaceCreatedSchema = savedPlaceSchema.omit({ sortOrder: true, createdAt: true });
export const savedLabelWrittenSchema = z.strictObject({ id, label: z.string() });
export const savedOkSchema = z.strictObject({ ok: z.literal(true) });
/** Machine-readable reasons a saved-data write was refused as conflicting with stored state. */
export const SAVED_CONFLICT_CODES = [
  "SAVED_LIST_LIMIT",
  "SAVED_PLACE_LIMIT",
  "SAVED_LIST_NAME_TAKEN",
  "SAVED_PLACE_DUPLICATE",
  "SAVED_PLACE_CHANGED",
] as const;
export type SavedConflictCode = (typeof SAVED_CONFLICT_CODES)[number];
export const savedConflictSchema = z.strictObject({
  error: z.string(),
  code: z.enum(SAVED_CONFLICT_CODES),
});
export const savedListsResponseSchema = z.strictObject({ lists: z.array(savedListSchema) });
export const savedPlacesResponseSchema = z.strictObject({ places: z.array(savedPlaceSchema) });
export const savedLabelsResponseSchema = z.strictObject({ labels: z.array(labeledPlaceSchema) });
export const savedCheckResponseSchema = z.strictObject({ listIds: z.array(id) });
export const savedImportResultSchema = z.strictObject({
  listId: id,
  name: z.string(),
  imported: z.number().int().nonnegative().safe(),
  skippedDuplicates: z.number().int().nonnegative().safe(),
});
export const savedIdParamsSchema = z.object({ id });
export const savedLabelParamsSchema = z.object({ label: z.string().min(1) });
/**
 * The place to look up, as `savedPlaceKey` gives it: a durable place id, or
 * `coordinate:<lat>,<lng>` (six decimals) for a session-local place, which
 * matches the stored rows without an id at those coordinates.
 */
export const savedCheckQuerySchema = z.object({
  /** JSON-encoded secondary IDs; query parameters are strings on the wire. */
  ids: z
    .string()
    .max(1 + MAX_SAVED_PLACE_IDS * (2 * MAX_PERSISTED_PLACE_ID_LENGTH + 6))
    .optional(),
  placeId: z
    .string()
    .max(200)
    .regex(
      /^(?:coordinate:-?\d{1,2}\.\d{6},-?\d{1,3}\.\d{6}|(?!(?:style-poi|saved|label|coordinate):)[a-z][a-z0-9-]*:.+)$/,
      "Invalid placeId",
    )
    .refine((id) => id.startsWith("coordinate:") || isPersistablePlaceId(id)),
});
export const savedExportQuerySchema = z.object({
  format: z.enum(SAVED_EXPORT_FORMATS).default("geojson"),
});
export const savedCreateListSchema = z.object({
  name: z.string().max(MAX_SAVED_NAME_LENGTH),
  icon: z.string().max(50).optional(),
  isPrivate: z.boolean().optional(),
});
export const savedUpdateListSchema = savedCreateListSchema
  .partial()
  .extend({ icon: z.string().max(50).nullable().optional(), sortOrder: integer.optional() });
const placeInput = {
  name: z.string().max(500),
  address: z.string().max(500).nullable().optional(),
  lat: latitude,
  lng: longitude,
  placeId: persistedPlaceIdSchema.nullable().optional(),
  fieldContributors: savedFieldContributorsSchema.optional(),
  ids: savedIdsSchema.optional(),
};
export const savedCreatePlaceSchema = z.object({
  ...placeInput,
  name: placeInput.name.min(1),
  note: z.string().max(2000).nullable().optional(),
});
export const savedUpdatePlaceSchema = savedCreatePlaceSchema
  .omit({ placeId: true, ids: true, fieldContributors: true })
  .partial()
  .extend({
    name: z.string().max(500).optional(),
    sortOrder: integer.optional(),
    /** Another of the caller's lists to move the place to, after the places already there. */
    listId: id.optional(),
  });
/** The place as the person saw it when they agreed to remove it. */
export const savedRemovePlaceSchema = z.strictObject({ listId: id, note: z.string().nullable() });
export const savedWriteLabelSchema = z.object({
  ...placeInput,
  icon: z.string().max(50).optional(),
  /** Another of the caller's labels that this write removes in the same transaction. */
  replaces: z.string().min(1).optional(),
});
export const savedImportSchema = z.strictObject({
  target: z.union([
    z.strictObject({ listId: id }),
    z.strictObject({ name: z.string().min(1).max(MAX_SAVED_NAME_LENGTH).regex(/^[^$]/) }),
  ]),
  places: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(500),
        address: z.string().max(500).optional(),
        lat: latitude,
        lng: longitude,
        placeId: persistedPlaceIdSchema.optional(),
        note: z.string().max(2000).optional(),
        fieldContributors: savedFieldContributorsSchema.optional(),
        ids: savedIdsSchema.optional(),
      }),
    )
    .min(1)
    .max(MAX_SAVED_IMPORT_PLACES),
});
export type SavedList = z.infer<typeof savedListSchema>;
export type SavedPlace = z.infer<typeof savedPlaceSchema>;
export type LabeledPlace = z.infer<typeof labeledPlaceSchema>;
export type ImportPlacesInput = z.infer<typeof savedImportSchema>;
export type ImportPlacesResult = z.infer<typeof savedImportResultSchema>;

export type CreateSavedListInput = z.infer<typeof savedCreateListSchema>;
export type UpdateSavedListInput = z.infer<typeof savedUpdateListSchema>;
export type CreateSavedPlaceInput = z.infer<typeof savedCreatePlaceSchema>;
export type UpdateSavedPlaceInput = z.infer<typeof savedUpdatePlaceSchema>;
export type RemoveSavedPlaceInput = z.infer<typeof savedRemovePlaceSchema>;
export type WriteSavedLabelInput = z.infer<typeof savedWriteLabelSchema>;
