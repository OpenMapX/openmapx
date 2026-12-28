import { expectedOwner, useNavigationStore } from "@openmapx/core";
import { apiClient, endSharedTrip } from "@openmapx/core/navigation/api";
import { shareTrip, stopSharingTrip, unwrapSharingResponse } from "@openmapx/core/sharing-sdk";
import { endedByPage } from "./ArrivalShareGuard";
import type { TripCommands } from "./tripCommands";
import { settledOwner } from "./tripOwner";

/**
 * Makes a link for the trip, unless it has one by now. The key that writes goes
 * from the server's answer to the trip's session, which sends the progress, and
 * nowhere else.
 */
export async function shareArrival(
  commands: TripCommands,
  { tripSessionId, ownerId }: { tripSessionId: string | null; ownerId: string },
): Promise<void> {
  const { sharing } = useNavigationStore.getState();
  if (sharing?.ownerId === ownerId) return;
  // Somebody who was signed in here before shares the trip, and that has to end first.
  if (sharing) await commands.share({ action: "end", token: sharing.token });
  const sameTrip = () => useNavigationStore.getState().tripSessionId === tripSessionId;
  if (!sameTrip()) throw new Error("Another trip has begun");
  const { publishKey, token } = await shareTrip(expectedOwner(ownerId)).then(unwrapSharingResponse);
  try {
    // Another trip may have begun meanwhile, or somebody else have signed in.
    await commands.share(
      { action: "start", sharing: { publishKey, token, ownerId } },
      () => sameTrip() && settledOwner() === ownerId,
    );
  } catch (error) {
    await endSharedTrip(publishKey, apiClient).catch(() => undefined);
    throw error;
  }
}

async function endOnServer(token: string, ownerId: string): Promise<void> {
  const response = await stopSharingTrip(token, expectedOwner(ownerId));
  // The server knows no such share of the account, so there is nothing left to stop.
  if (response.status !== 404) unwrapSharingResponse(response);
}

/**
 * Has the trip's session send nothing more and the server end the share, neither
 * waiting for the other. `unconfirmed` when only the session did: the people with
 * the link may then see the last position until the server forgets it. Rejects
 * when neither did, because the trip is then still shared.
 */
export async function stopSharingArrival(
  commands: TripCommands,
  { token, ownerId }: { token: string; ownerId: string },
): Promise<"ended" | "unconfirmed"> {
  const before = endedByPage.token;
  endedByPage.token = token;
  const [session, server] = await Promise.allSettled([
    commands.share({ action: "end", token }),
    endOnServer(token, ownerId),
  ]);
  // The server refuses the next update of a session that did not hear of it, which then stops too.
  if (server.status === "fulfilled") return "ended";
  if (session.status === "fulfilled") return "unconfirmed";
  endedByPage.token = before;
  throw session.reason;
}
