"use client";

import {
  atNextDeadline,
  roadConditionDeadline,
  roadConditionExpired,
  serverNow,
} from "@openmapx/core";
import { useCallback, useEffect, useRef } from "react";

/** What a feature says of the time it may be shown until: an `expiresAt` of its source, if any. */
const stated = (feature: GeoJSON.Feature) => ({
  expiresAt:
    typeof feature.properties?.expiresAt === "string" ? feature.properties.expiresAt : undefined,
});

/**
 * Shows a collection through `show` and takes each feature out of it at the
 * deadline its source states, also while no refresh answers. `onEnd` is called
 * when one ran out, so that a popup about it can close. Showing another
 * collection replaces the wait, hiding the layer ends it.
 */
export function useFeaturesUntilDeadline<C extends GeoJSON.FeatureCollection>(
  visible: boolean,
  show: (collection: C) => void,
  onEnd?: () => void,
): (collection: C) => void {
  const stopRef = useRef(() => {});
  const showRef = useRef(show);
  const onEndRef = useRef(onEnd);
  useEffect(() => {
    showRef.current = show;
    onEndRef.current = onEnd;
  }, [show, onEnd]);
  const publish = useCallback(function publish(collection: C) {
    stopRef.current();
    const now = serverNow();
    const features = collection.features.filter((f) => !roadConditionExpired(stated(f), now));
    const held =
      features.length === collection.features.length ? collection : { ...collection, features };
    showRef.current(held);
    stopRef.current = atNextDeadline(
      features.map((feature) => roadConditionDeadline(stated(feature))),
      serverNow,
      () => {
        publish(held);
        onEndRef.current?.();
      },
    );
  }, []);
  useEffect(() => {
    if (!visible) stopRef.current();
  }, [visible]);
  useEffect(() => () => stopRef.current(), []);
  return publish;
}
