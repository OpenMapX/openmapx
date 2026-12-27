import z from "zod/v4";
import { EXPORT_CONTENT_TYPE } from "../../../saved-place-export";
import { httpErrorSchema, json } from "../../../services/data-manager/contracts/common";
import { authenticationRetryAfterHeadersSchema } from "../../../services/data-manager/contracts/headers";
import type { ApiOperation } from "../operation";
import * as s from "./schemas";

export * from "./schemas";

const common = {
  400: json(httpErrorSchema),
  401: json(httpErrorSchema),
  403: json(httpErrorSchema),
  404: json(httpErrorSchema),
  413: json(httpErrorSchema),
  415: json(httpErrorSchema),
  429: json(
    z.union([
      httpErrorSchema,
      z.strictObject({ error: z.string(), retryAfter: z.number().int().nonnegative() }),
    ]),
    authenticationRetryAfterHeadersSchema,
  ),
  500: json(httpErrorSchema),
};
const ok = { ...common, 200: json(s.savedOkSchema) };
/** Writes that can be refused because of the account's stored lists and places. */
const conflict = { 409: json(s.savedConflictSchema) };
const editTrip = {
  ...ok,
  409: json(z.strictObject({ error: z.string(), code: z.literal("SAVED_JOURNEY_STATE_CHANGED") })),
};
export const savedOperations = {
  listSavedJourneys: {
    method: "GET",
    path: "/api/saved/journeys",
    auth: "session",
    responses: { ...common, 200: json(s.savedJourneysResponseSchema) },
  },
  createSavedJourney: {
    method: "POST",
    path: "/api/saved/journeys",
    auth: "session",
    request: { body: s.savedCreateJourneySchema },
    responses: {
      ...ok,
      409: json(z.strictObject({ error: z.string(), code: z.literal("SAVED_JOURNEY_LIMIT") })),
      503: json(
        z.strictObject({ error: z.string(), code: z.literal("SAVED_DESTINATION_UNAVAILABLE") }),
      ),
    },
  },
  renameSavedJourney: {
    method: "PATCH",
    path: "/api/saved/journeys/:id",
    auth: "session",
    request: { params: s.savedIdParamsSchema, body: s.savedJourneyNameSchema },
    responses: editTrip,
  },
  deleteSavedJourney: {
    method: "DELETE",
    path: "/api/saved/journeys/:id",
    auth: "session",
    request: { params: s.savedIdParamsSchema },
    responses: editTrip,
  },
  // A separate path ensures older servers cannot silently ignore the state condition.
  deleteUnavailableSavedJourney: {
    method: "DELETE",
    path: "/api/saved/journeys/:id/unavailable/:state",
    auth: "session",
    request: { params: s.unavailableJourneySchema },
    responses: editTrip,
  },
  listSavedLists: {
    method: "GET",
    path: "/api/saved/lists",
    auth: "session",
    responses: { ...common, 200: json(s.savedListsResponseSchema) },
  },
  createSavedList: {
    method: "POST",
    path: "/api/saved/lists",
    auth: "session",
    request: { body: s.savedCreateListSchema },
    responses: { ...common, ...conflict, 200: json(s.savedListCreatedSchema) },
  },
  importSavedPlaces: {
    method: "POST",
    path: "/api/saved/lists/import",
    auth: "session",
    request: { body: s.savedImportSchema },
    responses: { ...common, ...conflict, 200: json(s.savedImportResultSchema) },
  },
  updateSavedList: {
    method: "PATCH",
    path: "/api/saved/lists/:id",
    auth: "session",
    request: { params: s.savedIdParamsSchema, body: s.savedUpdateListSchema },
    responses: { ...ok, ...conflict },
  },
  deleteSavedList: {
    method: "DELETE",
    path: "/api/saved/lists/:id",
    auth: "session",
    request: { params: s.savedIdParamsSchema },
    responses: ok,
  },
  listSavedListPlaces: {
    method: "GET",
    path: "/api/saved/lists/:id/places",
    auth: "session",
    request: { params: s.savedIdParamsSchema },
    responses: { ...common, 200: json(s.savedPlacesResponseSchema) },
  },
  createSavedPlace: {
    method: "POST",
    path: "/api/saved/lists/:id/places",
    auth: "session",
    request: { params: s.savedIdParamsSchema, body: s.savedCreatePlaceSchema },
    responses: { ...common, ...conflict, 200: json(s.savedPlaceCreatedSchema) },
  },
  exportSavedList: {
    method: "GET",
    path: "/api/saved/lists/:id/export",
    auth: "session",
    request: { params: s.savedIdParamsSchema, query: s.savedExportQuerySchema },
    responses: {
      ...common,
      200: {
        kind: "text-download",
        mediaTypes: Object.values(EXPORT_CONTENT_TYPE),
        mediaTypeQuery: {
          name: "format",
          default: s.savedExportQuerySchema.parse({}).format,
          values: EXPORT_CONTENT_TYPE,
        },
        headers: z.object({ "content-disposition": z.string().startsWith("attachment;") }),
      },
    },
  },
  updateSavedPlace: {
    method: "PATCH",
    path: "/api/saved/places/:id",
    auth: "session",
    request: { params: s.savedIdParamsSchema, body: s.savedUpdatePlaceSchema },
    responses: { ...ok, ...conflict },
  },
  deleteSavedPlace: {
    method: "DELETE",
    path: "/api/saved/places/:id",
    auth: "session",
    request: { params: s.savedIdParamsSchema },
    responses: ok,
  },
  // A separate path ensures older servers cannot silently ignore the condition. The note
  // is in the body because addresses are logged.
  removeSavedPlace: {
    method: "POST",
    path: "/api/saved/places/:id/remove",
    auth: "session",
    request: { params: s.savedIdParamsSchema, body: s.savedRemovePlaceSchema },
    responses: { ...ok, ...conflict },
  },
  listSavedLabels: {
    method: "GET",
    path: "/api/saved/labels",
    auth: "session",
    responses: { ...common, 200: json(s.savedLabelsResponseSchema) },
  },
  writeSavedLabel: {
    method: "PUT",
    path: "/api/saved/labels/:label",
    auth: "session",
    request: { params: s.savedLabelParamsSchema, body: s.savedWriteLabelSchema },
    responses: { ...common, 200: json(s.savedLabelWrittenSchema) },
  },
  deleteSavedLabel: {
    method: "DELETE",
    path: "/api/saved/labels/:label",
    auth: "session",
    request: { params: s.savedLabelParamsSchema },
    responses: ok,
  },
  checkSavedPlace: {
    method: "GET",
    path: "/api/saved/check",
    auth: "session",
    request: { query: s.savedCheckQuerySchema },
    responses: { ...common, 200: json(s.savedCheckResponseSchema) },
  },
} as const satisfies Record<string, ApiOperation>;
