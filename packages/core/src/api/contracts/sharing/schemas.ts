import z from "zod/v4";
import {
  type journeyScheduleSchema,
  type journeyWaypointSchema,
  journeyIntentSchema as sharingRouteSchema,
} from "../../../routing/journeyIntent";
import { nativeTripProgressBodySchema, nativeTripProgressSchema } from "../native-client/schemas";
import {
  savedCreateListSchema,
  savedCreatePlaceSchema,
  savedListSchema,
  savedPlaceSchema,
  savedUpdatePlaceSchema,
} from "../saved/schemas";

export const SHARE_TOKEN_PATTERN = "^[A-Za-z0-9_-]{20,64}$";
export const MAX_SHARES_PER_USER = 100;
export const MAX_SNAPSHOT_PLACES = 1000;
export const MAX_EXPIRES_IN_DAYS = 365;
/** 1000 places can each retain 64KiB of captured attribution plus bounded text. */
export const MAX_PUBLIC_SHARE_JSON_BYTES = 128 * 1024 * 1024;
const id = z.uuid();
const token = z.string().regex(new RegExp(SHARE_TOKEN_PATTERN));
const timestamp = z.iso.datetime({ offset: true });

export { sharingRouteSchema };
export const sharingPlaceSchema = z.strictObject({
  ...savedCreatePlaceSchema.omit({ note: true }).shape,
  name: savedUpdatePlaceSchema.shape.name.unwrap(),
});
export const sharingListSnapshotSchema = z.strictObject({
  name: savedCreateListSchema.shape.name,
  icon: savedCreateListSchema.shape.icon.unwrap().nullable(),
  places: z.array(sharingPlaceSchema).max(MAX_SNAPSHOT_PLACES),
});
export const sharingPublicListSchema = sharingListSnapshotSchema.extend({
  type: z.literal("list"),
  mode: z.enum(["live", "snapshot"]),
  /** A live list holds more places than a share shows; these are its first ones. */
  placesTruncated: z.literal(true).optional(),
});
export const sharingPublicRouteSchema = z.strictObject({
  type: z.literal("route"),
  mode: z.literal("snapshot"),
  route: sharingRouteSchema,
});
/** What an invitation tells before an account accepts it; the places stay closed until then. */
export const sharingPublicInviteSchema = z.strictObject({
  type: z.literal("invite"),
  name: sharingListSnapshotSchema.shape.name,
  icon: sharingListSnapshotSchema.shape.icon,
  ownerName: z.string(),
});
const [activeTripSchema, arrivedTripSchema, endedTripSchema] = nativeTripProgressSchema.options;
/** Accounts may have longer names. */
export const MAX_TRIP_OWNER_NAME = 256;
const publicTripFields = {
  type: z.literal("trip"),
  ownerName: z.string().max(MAX_TRIP_OWNER_NAME),
};
/** A trip someone shares while they travel. Once it is over, only that is left of it. */
export const sharingPublicTripSchema = z.discriminatedUnion("status", [
  z.strictObject({ ...publicTripFields, status: z.literal("waiting") }),
  activeTripSchema.extend(publicTripFields),
  arrivedTripSchema.extend(publicTripFields),
  endedTripSchema.extend({ type: publicTripFields.type }),
]);
export const sharingPublicSchema = z.discriminatedUnion("type", [
  sharingPublicListSchema,
  sharingPublicRouteSchema,
  sharingPublicInviteSchema,
  sharingPublicTripSchema,
]);
/** The key writes the trip's progress; the link's token only reads it. */
export const sharingTripCreatedSchema = z.strictObject({ publishKey: token, token });
export const sharingTripProgressSchema = nativeTripProgressBodySchema;
/** The progress of a trip whose share is unknown or over was refused. */
export const TRIP_SHARE_OVER = "TRIP_SHARE_OVER";
/** The server holds as many shared trips as it takes. */
export const TRIP_SHARES_FULL = "TRIP_SHARES_FULL";
/** A live or snapshot link opens for anyone; one account can accept an invite, once. */
export const sharingModeSchema = z.enum(["live", "snapshot", "invite"]);
export const sharingOwnerSchema = z.strictObject({
  id,
  targetType: z.enum(["list", "route"]),
  targetId: id.nullable(),
  mode: sharingModeSchema,
  label: z.string().max(500),
  createdAt: timestamp,
  updatedAt: timestamp,
  expiresAt: timestamp.nullable(),
});
const expiry = z.number().int().min(1).max(MAX_EXPIRES_IN_DAYS).optional();
export const sharingCreateSchema = z.discriminatedUnion("targetType", [
  z.strictObject({
    targetType: z.literal("list"),
    targetId: id,
    mode: sharingModeSchema,
    expiresInDays: expiry,
  }),
  z.strictObject({
    targetType: z.literal("route"),
    route: sharingRouteSchema,
    expiresInDays: expiry,
  }),
]);
export const sharingCreatedSchema = z.strictObject({ id, token, share: sharingOwnerSchema });
export const sharingRotatedSchema = z.strictObject({ token });
/** An account that can read one of the caller's lists. */
export const sharingGrantSchema = z.strictObject({
  id,
  listId: id,
  recipientName: z.string(),
  createdAt: timestamp,
});
export const sharingListSchema = z.strictObject({
  shares: z.array(sharingOwnerSchema).max(MAX_SHARES_PER_USER),
  grants: z.array(sharingGrantSchema),
});
export const sharingAcceptSchema = z.strictObject({ token });
export const sharingAcceptedSchema = z.strictObject({ listId: id });
/** Another account's list the caller can read. */
export const sharingReceivedListSchema = z.strictObject({
  ...savedListSchema.pick({ id: true, name: true, icon: true, placeCount: true }).shape,
  grantId: id,
  ownerName: z.string(),
});
export const sharingReceivedListsSchema = z.strictObject({
  lists: z.array(sharingReceivedListSchema),
});
/** A saved place without its note and what only its owner's view of the list needs. */
export const sharingReceivedPlaceSchema = savedPlaceSchema.omit({
  note: true,
  sortOrder: true,
  createdAt: true,
});
export const sharingReceivedPlacesSchema = z.strictObject({
  places: z.array(sharingReceivedPlaceSchema),
});
export const sharingOkSchema = z.strictObject({ ok: z.literal(true) });
export const sharingIdParamsSchema = z.strictObject({ id });
export const sharingTokenParamsSchema = z.strictObject({ token });
export const sharingPublicHeadersSchema = z.object({ "cache-control": z.literal("no-store") });
export const sharingOwnerHeadersSchema = z.object({
  "cache-control": z.literal("private, no-store"),
  pragma: z.literal("no-cache"),
  vary: z.string().regex(/(?:^|,\s*)Cookie(?:\s*,|$)/i),
});
export type OwnerShare = z.infer<typeof sharingOwnerSchema>;
export type OwnerSharing = z.infer<typeof sharingListSchema>;
export type ListGrant = z.infer<typeof sharingGrantSchema>;
export type ReceivedList = z.infer<typeof sharingReceivedListSchema>;
export type ReceivedPlace = z.infer<typeof sharingReceivedPlaceSchema>;
export type RouteShareWaypoint = z.infer<typeof journeyWaypointSchema>;
export type ShareWaypointSchedule = z.infer<typeof journeyScheduleSchema>;
export type RouteSharePayload = z.infer<typeof sharingRouteSchema>;
export type StoredListSnapshot = z.infer<typeof sharingListSnapshotSchema>;
export type PublicSharePlace = z.infer<typeof sharingPlaceSchema>;
export type PublicListShare = z.infer<typeof sharingPublicListSchema>;
export type PublicRouteShare = z.infer<typeof sharingPublicRouteSchema>;
export type PublicInvite = z.infer<typeof sharingPublicInviteSchema>;
export type PublicTrip = z.infer<typeof sharingPublicTripSchema>;
export type CreatedTripShare = z.infer<typeof sharingTripCreatedSchema>;
export type PublicShare = z.infer<typeof sharingPublicSchema>;
export type CreateShareInput = z.infer<typeof sharingCreateSchema>;
