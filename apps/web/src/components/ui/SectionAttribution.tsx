"use client";

import type { Attribution } from "@openmapx/mobility-core/attribution";
import { AttributionStrip } from "./AttributionStrip";

/** Section credits use the same captured policies and complete details as other content. */
export function SectionAttribution({
  attributions,
  inset = false,
  keepVisibleWithContent = false,
}: {
  attributions: readonly Attribution[];
  inset?: boolean;
  keepVisibleWithContent?: boolean;
}) {
  if (!attributions.length) return null;
  return (
    <AttributionStrip
      inset={inset}
      attributions={[...attributions]}
      variant="plain"
      keepVisibleWithContent={keepVisibleWithContent}
    />
  );
}
