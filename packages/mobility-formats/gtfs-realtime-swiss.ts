import { PbfReader } from "pbf";
import { decodeGtfsRtFeedToObject, type GtfsRtFeedObject } from "./gtfs-realtime.js";

const FEED_ENTITY = 2;
const ENTITY_TRIP_UPDATE = 3;
const TRIP_UPDATE_TRIP = 1;
const TRIP_ORIGINAL_TRIP_ID = 8;

/**
 * Decode the Swiss national GTFS-RT feed. Its trip descriptors name the journey
 * in `original_trip_id`, a profile field the standard bindings discard; it is
 * the only identifier the feed shares with OJP.
 */
export function decodeSwissGtfsRtFeedToObject(input: Uint8Array | ArrayBuffer): GtfsRtFeedObject {
  const feed = decodeGtfsRtFeedToObject(input);
  readOriginalTripIds(input).forEach((originalTripId, index) => {
    const trip = feed.entity?.[index]?.tripUpdate?.trip;
    if (trip && originalTripId) trip.originalTripId = originalTripId;
  });
  return feed;
}

/** One entry per feed entity, in feed order. */
function readOriginalTripIds(input: Uint8Array | ArrayBuffer): Array<string | undefined> {
  return new PbfReader(input).readFields<Array<string | undefined>>((field, entities, feed) => {
    if (field !== FEED_ENTITY) return;
    const entity: { originalTripId?: string } = {};
    feed.readMessage((entityField, _, entityPbf) => {
      if (entityField !== ENTITY_TRIP_UPDATE) return;
      entityPbf.readMessage((updateField, _, updatePbf) => {
        if (updateField !== TRIP_UPDATE_TRIP) return;
        updatePbf.readMessage((tripField, _, tripPbf) => {
          if (tripField === TRIP_ORIGINAL_TRIP_ID) entity.originalTripId = tripPbf.readString();
        }, null);
      }, null);
    }, null);
    entities.push(entity.originalTripId);
  }, []);
}
