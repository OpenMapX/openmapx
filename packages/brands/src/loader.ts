import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  contributorsForFields,
  parseContributors,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { BrandArtifact, BrandEntry } from "./types";

export interface BrandIndex {
  entries: readonly BrandEntry[];
  byQid: ReadonlyMap<string, BrandEntry>;
  /** NSI version the artifact was generated from — surfaced in attribution. */
  source: string;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * Reads the committed artifact and builds the lookup index.
 *
 * The artifact is deliberately pre-normalized: `matchNames` are already
 * lowercase and diacritic-free, so loading is a parse plus a Map build rather
 * than a per-entry normalization pass. Brands supplied by the same datasets
 * share one frozen set of receipts. Callers should cache the result — see
 * `index.ts`.
 */
export function loadBrandIndex(): BrandIndex {
  const path = join(dirname(fileURLToPath(import.meta.url)), "data", "brands-index.json");
  const artifact = JSON.parse(readFileSync(path, "utf8")) as BrandArtifact;

  if (artifact.v !== 3) {
    throw new Error(`Unsupported brand artifact version: ${String(artifact.v)}`);
  }

  const sourceCredits = parseContributors(artifact.sourceCredits);
  if (!sourceCredits) throw new Error("Invalid brand artifact source credits");
  const receipts = artifact.origins.map((origins) => {
    const fieldContributors = Object.fromEntries(
      Object.entries(origins).map(([field, sourceIds]) => [
        field,
        snapshotContributors(
          sourceCredits.filter((receipt) => sourceIds.includes(receipt.sourceId)),
        ),
      ]),
    );
    return deepFreeze({
      fieldContributors,
      contributors: contributorsForFields(fieldContributors, Object.keys(origins)),
    });
  });
  const entries = artifact.brands.map(({ origins, ...entry }): BrandEntry => {
    const shared = receipts[origins];
    if (!shared) throw new Error(`Unknown brand origins for ${entry.qid}`);
    return { ...entry, ...shared };
  });
  const byQid = new Map<string, BrandEntry>();
  for (const entry of entries) byQid.set(entry.qid, entry);
  return { entries, byQid, source: artifact.source };
}
