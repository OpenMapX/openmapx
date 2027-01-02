import type { TidesPayload } from "@openmapx/core";

/**
 * A source of tides or coastal water levels for places. The host asks every
 * enabled provider for a position at once and shows a prediction before mere
 * measurements, then the station closest to the place.
 */
export interface TidesProvider {
  /** Unique within the integration, such as the place-id scheme of its stations. */
  readonly id: string;
  /**
   * The tides at the nearest station that is close enough to speak for this
   * position, or `null` when there is none. Reject when the source could not
   * be read, so that an outage is not taken for a place without tides.
   */
  getTides(lat: number, lng: number): Promise<TidesPayload | null>;
}
