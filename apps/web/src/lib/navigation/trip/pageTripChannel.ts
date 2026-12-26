import type { FixInput } from "@openmapx/core";
import type { MobileNavigationSession, WebToNativeMessage } from "@openmapx/core/navigation";
import { BridgeError, NativeCommandError } from "../../mobile/bridgeClient";
import type { PageTrip, PageTripNews } from "./pageTrip";
import type { TripChannel, TripReply } from "./tripChannel";
import type { TripCheckpoint } from "./tripCheckpoint";

/**
 * The way to the trip session that this page runs itself. Its code is fetched
 * when a trip is about to start: most visits to the map never need it.
 */
export class PageTripChannel implements TripChannel {
  private opening: Promise<{ trip: PageTrip; checkpoint: TripCheckpoint }> | null = null;

  constructor(private readonly onNews: (news: PageTripNews) => void) {}

  /** Makes the session ready, so that a trip starts at once and also without a connection. */
  load = async (): Promise<void> => {
    await this.open();
  };

  async request(
    type: WebToNativeMessage["type"],
    payload: unknown,
    { sessionId, revision }: { sessionId?: string; revision?: number } = {},
  ): Promise<TripReply> {
    // Only a preparation can begin a trip.
    if (!this.opening && type !== "session.prepare") throw new NativeCommandError("no-session");
    const { trip } = await this.open().catch(() => {
      throw new BridgeError("no-transport");
    });
    const command = {
      type,
      payload,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(revision === undefined ? {} : { revision }),
    } as Parameters<PageTrip["dispatch"]>[0];
    const reply = await trip.dispatch(command);
    if (!reply) throw new BridgeError("invalid-response");
    if (reply.type === "native.error") throw new NativeCommandError(reply.payload.code);
    return reply;
  }

  /** Says whose the trips started from now on are; undefined while that is not known. */
  async startFor(ownerId: string | null | undefined): Promise<void> {
    const { checkpoint } = await this.open();
    checkpoint.ownerId = ownerId;
  }

  /** Goes on with a trip from before the page was loaded. */
  async resume(ownerId: string | null, session: MobileNavigationSession): Promise<void> {
    const { trip, checkpoint } = await this.open();
    checkpoint.ownerId = ownerId;
    await trip.resume(session);
  }

  /** Tells the trip where the traveller is. */
  locate({ coords: [longitude, latitude], accuracy, heading, speed, timestampMs }: FixInput): void {
    void this.opening?.then(({ trip }) =>
      trip.locate({
        timestamp: timestampMs,
        coords: { latitude, longitude, accuracy, heading, speed },
      }),
    );
  }

  private open() {
    this.opening ??= Promise.all([import("./pageTrip"), import("./tripCheckpoint")]).then(
      ([{ createPageTrip }, { TripCheckpoint }]) => {
        const checkpoint = new TripCheckpoint();
        return { trip: createPageTrip(checkpoint, this.onNews), checkpoint };
      },
    );
    this.opening.catch(() => {
      // The next attempt fetches the code again.
      this.opening = null;
    });
    return this.opening;
  }
}
