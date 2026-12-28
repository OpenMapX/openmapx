import {
  type ApiClient,
  endSharedTrip,
  isApiClientError,
  sendTripProgress,
  type TripProgressUpdate,
} from "@openmapx/core/navigation/api";
import { RemoteRequests } from "./remoteRequests";

/** The server does not know the share, or has ended it. */
const isOver = (error: unknown) => isApiClientError(error) && error.status === 404;

/** Not longer than until the next update. */
const REQUEST_TIMEOUT_MS = 20_000;

/** Why no update of a share will be taken any more. */
export interface ShareRefusal {
  publishKey: string;
  /** The server does not know the share, or not this version of the app. */
  reason: "over" | "update-required";
}

/** Tells the server where a shared trip is. What fails is not repeated: the next update says more. */
export class TripShareService {
  private readonly updates = new RemoteRequests(REQUEST_TIMEOUT_MS);

  constructor(private readonly deps: { client: ApiClient }) {}

  /** Gives up the update under way. The end of a share is always left to finish. */
  abortAll(): void {
    this.updates.abortAll();
  }

  /** Null unless the server refuses this share for good. */
  async request(update: TripProgressUpdate): Promise<ShareRefusal | null> {
    const { publishKey } = update;
    const answer = await this.updates.run(async (signal) => {
      try {
        await sendTripProgress(update, this.deps.client, { signal });
        return { over: false };
      } catch (error) {
        if (isOver(error)) return { over: true };
        throw error;
      }
    });
    if (answer === "update-required") return { publishKey, reason: answer };
    return typeof answer !== "string" && answer.over ? { publishKey, reason: "over" } : null;
  }

  async end(publishKey: string): Promise<null> {
    try {
      await endSharedTrip(publishKey, this.deps.client, { timeoutMs: REQUEST_TIMEOUT_MS });
    } catch (error) {
      if (!isOver(error)) throw error;
    }
    return null;
  }
}
