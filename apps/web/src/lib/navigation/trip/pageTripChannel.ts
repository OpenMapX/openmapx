import type { FixInput } from "@openmapx/core";
import type { TripCommand, TripReply } from "@openmapx/navigation-session";
import { BridgeError, NativeCommandError } from "../../mobile/bridgeClient";
import type { PageTrip, TripScreen } from "./pageTrip";
import type { TripChannel } from "./tripChannel";
import type { SavedTripState, TripCheckpoint } from "./tripCheckpoint";

/** The browser fetches the code once, however often it is asked for. */
const fetchCode = () => Promise.all([import("./pageTrip"), import("./tripCheckpoint")]);

/**
 * The way to the trip session that this page runs itself. Its code is fetched
 * when a trip is about to start: most visits to the map never need it.
 */
export class PageTripChannel implements TripChannel {
  private opening: Promise<{ trip: PageTrip; checkpoint: TripCheckpoint }> | null = null;

  constructor(private readonly screen: TripScreen) {}

  /** Fetches the code, so that a trip starts at once and also without a connection. */
  load = async (): Promise<void> => {
    await fetchCode();
  };

  async request(
    type: TripCommand["type"],
    payload: unknown,
    { sessionId, revision }: Pick<TripCommand, "sessionId" | "revision"> = {},
  ): Promise<TripReply> {
    // Only a preparation can begin a trip.
    if (!this.opening && type !== "session.prepare") throw new NativeCommandError("no-session");
    const { trip } = await this.open().catch(() => {
      throw new BridgeError("no-transport");
    });
    const reply = await trip.dispatch({ type, payload, sessionId, revision } as TripCommand);
    if (reply.type === "native.error") throw new NativeCommandError(reply.payload.code);
    return reply;
  }

  /** Says whose the trip just prepared is; undefined for one that is not to be kept. */
  async belongsTo(ownerId: string | null | undefined): Promise<void> {
    const { checkpoint } = await this.open();
    checkpoint.ownerId = ownerId;
  }

  /**
   * Goes on with the trip that this browser kept and `offered`. The code that
   * guides may have to be fetched first, so `wanted` is asked again after that.
   */
  async resume(offered: SavedTripState, wanted: () => boolean): Promise<void> {
    const { trip, checkpoint } = await this.open();
    const saved = await checkpoint.take(offered, wanted);
    if (saved) await trip.resume(saved);
  }

  /** Tells the trip where the traveller is. */
  async locate(fix: FixInput): Promise<void> {
    const { coords, accuracy, heading, speed, timestampMs } = fix;
    const [longitude, latitude] = coords;
    const opened = await this.opening;
    await opened?.trip.locate({
      timestamp: timestampMs,
      coords: { latitude, longitude, accuracy, heading, speed },
    });
  }

  private open() {
    this.opening ??= fetchCode().then(([{ createPageTrip }, { TripCheckpoint }]) => {
      const checkpoint = new TripCheckpoint();
      return { trip: createPageTrip(checkpoint, this.screen), checkpoint };
    });
    this.opening.catch(() => {
      // The next attempt fetches the code again.
      this.opening = null;
    });
    return this.opening;
  }
}
