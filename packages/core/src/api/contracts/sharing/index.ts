import z from "zod/v4";
import { httpErrorSchema, json } from "../../../services/data-manager/contracts/common";
import { authenticationRetryAfterHeadersSchema } from "../../../services/data-manager/contracts/headers";
import { mobileProtocolUnsupportedSchema } from "../native-client/schemas";
import type { ApiOperation } from "../operation";
import * as s from "./schemas";

export * from "./schemas";

const errors = {
  400: json(httpErrorSchema),
  401: json(httpErrorSchema),
  403: json(httpErrorSchema),
  404: json(httpErrorSchema),
  409: json(httpErrorSchema),
  413: json(httpErrorSchema),
  415: json(httpErrorSchema),
  500: json(httpErrorSchema),
  429: json(
    z.union([
      httpErrorSchema,
      z.strictObject({ error: z.string(), retryAfter: z.number().int().nonnegative() }),
    ]),
    authenticationRetryAfterHeadersSchema,
  ),
};
export const sharingOperations = {
  resolvePublicShare: {
    method: "GET",
    path: "/api/shares/resolve/:token",
    auth: "public",
    request: { params: s.sharingTokenParamsSchema },
    responses: { ...errors, 200: json(s.sharingPublicSchema, s.sharingPublicHeadersSchema) },
  },
  shareTrip: {
    method: "POST",
    path: "/api/shares/trips",
    auth: "session",
    responses: {
      ...errors,
      201: json(s.sharingTripCreatedSchema, s.sharingOwnerHeadersSchema),
      503: json(httpErrorSchema),
    },
  },
  stopSharingTrip: {
    method: "DELETE",
    path: "/api/shares/trips/:token",
    auth: "session",
    request: { params: s.sharingTokenParamsSchema },
    responses: {
      ...errors,
      200: json(s.sharingOkSchema, s.sharingOwnerHeadersSchema),
      503: json(httpErrorSchema),
    },
  },
  /** The publish key is the permission, so the travelling device needs no account here. */
  recordTripProgress: {
    method: "POST",
    path: "/api/shares/trips/progress",
    auth: "public",
    request: { body: s.sharingTripProgressSchema },
    responses: {
      ...errors,
      200: json(s.sharingOkSchema, s.sharingPublicHeadersSchema),
      426: json(mobileProtocolUnsupportedSchema),
      503: json(httpErrorSchema),
    },
  },
  listOwnerShares: {
    method: "GET",
    path: "/api/shares",
    auth: "session",
    responses: { ...errors, 200: json(s.sharingListSchema, s.sharingOwnerHeadersSchema) },
  },
  createShare: {
    method: "POST",
    path: "/api/shares",
    auth: "session",
    request: { body: s.sharingCreateSchema },
    responses: { ...errors, 201: json(s.sharingCreatedSchema, s.sharingOwnerHeadersSchema) },
  },
  rotateShareToken: {
    method: "POST",
    path: "/api/shares/:id/rotate",
    auth: "session",
    request: { params: s.sharingIdParamsSchema },
    responses: { ...errors, 200: json(s.sharingRotatedSchema, s.sharingOwnerHeadersSchema) },
  },
  revokeShare: {
    method: "DELETE",
    path: "/api/shares/:id",
    auth: "session",
    request: { params: s.sharingIdParamsSchema },
    responses: { ...errors, 200: json(s.sharingOkSchema, s.sharingOwnerHeadersSchema) },
  },
  revokeListGrant: {
    method: "DELETE",
    path: "/api/shares/grants/:id",
    auth: "session",
    request: { params: s.sharingIdParamsSchema },
    responses: { ...errors, 200: json(s.sharingOkSchema, s.sharingOwnerHeadersSchema) },
  },
  acceptListInvite: {
    method: "POST",
    path: "/api/shares/received",
    auth: "session",
    request: { body: s.sharingAcceptSchema },
    responses: { ...errors, 200: json(s.sharingAcceptedSchema, s.sharingOwnerHeadersSchema) },
  },
  listReceivedLists: {
    method: "GET",
    path: "/api/shares/received",
    auth: "session",
    responses: { ...errors, 200: json(s.sharingReceivedListsSchema, s.sharingOwnerHeadersSchema) },
  },
  listReceivedListPlaces: {
    method: "GET",
    path: "/api/shares/received/:id/places",
    auth: "session",
    request: { params: s.sharingIdParamsSchema },
    responses: { ...errors, 200: json(s.sharingReceivedPlacesSchema, s.sharingOwnerHeadersSchema) },
  },
} as const satisfies Record<string, ApiOperation>;
