import type { ApiClient, ApiRequestOptions } from "./client";
import type { TripProgressUpdate } from "./contracts/native-client/schemas";
import { API_ENDPOINTS } from "./endpoints";

/**
 * Tells the people who follow a shared trip where it is. The key in the update
 * is the permission, so an account's cookies stay out of the request.
 */
export async function sendTripProgress(
  update: TripProgressUpdate,
  client: ApiClient,
  options: ApiRequestOptions = {},
): Promise<void> {
  await client.post(API_ENDPOINTS.tripProgress, update, { ...options, credentials: "omit" });
}

/**
 * Tells the server that a shared trip is over. The key counts whatever the
 * trip's revision, so whoever holds it can end the share.
 */
export function endSharedTrip(
  publishKey: string,
  client: ApiClient,
  options?: ApiRequestOptions,
): Promise<void> {
  const ended = { publishKey, revision: 0, progress: { status: "ended" } } as const;
  return sendTripProgress(ended, client, options);
}
