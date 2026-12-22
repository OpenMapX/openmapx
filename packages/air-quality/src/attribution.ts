import type { Attribution } from "@openmapx/mobility-core/attribution";
import { snapshotContributors } from "@openmapx/mobility-core/contributors";
import type { AirQualityEvidence } from "./types";

/** Project only the evidence used by a displayed value, preserving each distinct grant. */
export function airQualityCredits(
  evidence: readonly AirQualityEvidence[],
  derived: boolean,
): Attribution[] {
  return snapshotContributors(
    evidence.flatMap((item) =>
      item.sources
        .filter((source) => item.sourceIds.includes(source.sourceId))
        .map(
          (source): Attribution => ({
            sourceId: source.sourceId,
            name: source.name,
            ...(source.url ? { url: source.url } : {}),
            ...(source.owner ? { publisher: { name: source.owner } } : {}),
            ...(source.licensing ? { licensing: source.licensing } : {}),
            ...(source.attribution ? { attributionText: source.attribution } : {}),
            ...(derived ? { modified: true } : {}),
          }),
        ),
    ),
  );
}
