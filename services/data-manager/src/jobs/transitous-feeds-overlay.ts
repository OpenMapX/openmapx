import { existsSync, readFileSync } from "node:fs";
import {
  type FeedOverlay,
  type FeedOverlayPatch,
  feedOverlaySourceId,
  operatorSourceId,
  parseFeedOverlay,
  validateFeedOverlayUrl,
} from "@openmapx/transitous-core";
import { atomicWriteJsonSync } from "../utils/atomic-write.js";

export {
  type FeedOverlay,
  type FeedOverlayGtfsSource,
  operatorSourceId,
  parseFeedOverlay,
} from "@openmapx/transitous-core";

export interface FeedOverlayApplyResult {
  applied: number;
  added: number;
  quarantined: number;
  unmatched: FeedOverlayPatch[];
}

export interface MaterializeFeedOverlayForRunOptions {
  runId: string;
  register(source: { runId: string; sourceId: string; remoteUrl: URL }): URL;
}

interface FeedSource {
  name?: string;
  url?: string;
  "url-override"?: string;
  "openmapx-source-id"?: string;
  [key: string]: unknown;
}

export interface FeedFile {
  region: string;
  sources?: FeedSource[];
  [key: string]: unknown;
}

/**
 * Build the only overlay that may enter the upstream catalog. Persistent
 * desired state remains unchanged; every operator URL is replaced with a
 * short-lived one-run relay capability first.
 */
export function materializeFeedOverlayForRun(
  overlay: FeedOverlay,
  options: MaterializeFeedOverlayForRunOptions,
): FeedOverlay {
  return {
    ...overlay,
    sources: overlay.sources.map((source) => {
      if (source.spec !== "gtfs") return structuredClone(source);
      const sourceId = operatorSourceId(source.region, source.name);
      const relayUrl = options.register({
        runId: options.runId,
        sourceId,
        remoteUrl: new URL(source.url),
      });
      return { ...structuredClone(source), url: relayUrl.toString() };
    }),
    patches: structuredClone(overlay.patches),
    quarantine: structuredClone(overlay.quarantine),
  };
}

export function catalogSourceId(region: string, name: string): string {
  return `catalog:${region}:${name}`;
}

export function readFeedOverlay(path: string): FeedOverlay | null {
  if (!existsSync(path)) return null;
  try {
    return parseFeedOverlay(JSON.parse(readFileSync(path, "utf-8")), path);
  } catch (error) {
    if ((error as Error).message.startsWith("Feeds overlay")) throw error;
    throw new Error(`Failed to parse feeds overlay at ${path}: ${(error as Error).message}`);
  }
}

/** Persist a validated v3 overlay with a durable same-directory atomic rename. */
export function writeFeedOverlayAtomic(path: string, overlay: FeedOverlay): void {
  const validated = parseFeedOverlay(overlay, path);
  atomicWriteJsonSync(path, validated, { durability: "full", mode: 0o600 });
}

function catalogIdentity(feed: FeedFile, source: FeedSource): string {
  return source["openmapx-source-id"] ?? catalogSourceId(feed.region, source.name ?? "");
}

/** Apply v3 desired-source records and enable/disable patches to a catalog clone. */
export function applyFeedOverlay(feeds: FeedFile[], overlay: FeedOverlay): FeedOverlayApplyResult {
  let added = 0;
  let quarantined = 0;
  const quarantinedIds = new Set(overlay.quarantine.map((entry) => entry.sourceId));
  const existingIds = new Set<string>();
  const existingNames = new Set<string>();
  const existingUrls = new Set<string>();
  for (const feed of feeds) {
    for (const source of feed.sources ?? []) {
      existingIds.add(catalogIdentity(feed, source));
      if (source.name) existingNames.add(`${feed.region}:${source.name.toLowerCase()}`);
      const rawUrl = source["url-override"] ?? source.url;
      if (rawUrl) {
        try {
          existingUrls.add(validateFeedOverlayUrl(rawUrl, "catalog source"));
        } catch {
          // Upstream catalog validation owns malformed URLs.
        }
      }
    }
  }

  for (const addition of overlay.sources) {
    const sourceId = feedOverlaySourceId(addition);
    if (quarantinedIds.has(sourceId)) {
      quarantined++;
      continue;
    }
    const normalizedName = `${addition.region}:${addition.name.toLowerCase()}`;
    if (
      existingIds.has(sourceId) ||
      existingNames.has(normalizedName) ||
      existingUrls.has(addition.url)
    ) {
      throw new Error(`Overlay source ${sourceId} collides with the pinned catalog`);
    }
    let feed = feeds.find((entry) => entry.region === addition.region);
    if (!feed) {
      feed = { region: addition.region, sources: [] };
      feeds.push(feed);
    }
    feed.sources ??= [];
    if (addition.spec === "gtfs") {
      feed.sources.push({
        name: addition.name,
        spec: "gtfs",
        type: "http",
        url: addition.url,
        "openmapx-source-id": sourceId,
        "openmapx-origin": "operator",
        license: {
          ...(addition.license.spdxIdentifier
            ? { "spdx-identifier": addition.license.spdxIdentifier }
            : {}),
          ...(addition.license.url ? { url: addition.license.url } : {}),
          "attribution-text": addition.license.attribution,
          ...(addition.license.publisher ? { publisher: addition.license.publisher } : {}),
          ...(addition.license.publisherUrl
            ? { "publisher-url": addition.license.publisherUrl }
            : {}),
        },
      });
    } else {
      feed.sources.push({
        name: addition.name,
        spec: "gbfs",
        type: "url",
        url: addition.url,
        "openmapx-source-id": sourceId,
        ...(addition.license ? { license: addition.license } : {}),
      });
    }
    existingIds.add(sourceId);
    existingNames.add(normalizedName);
    existingUrls.add(addition.url);
    added++;
  }

  let applied = 0;
  const unmatched: FeedOverlayPatch[] = [];
  for (const patch of overlay.patches) {
    // A schedule can have multiple realtime companions with the same
    // canonical ID. Leaving one behind can invalidate the generated config.
    // Enabling the timetable must not opt in an upstream-disabled companion.
    const matches = feeds.flatMap((feed) =>
      (feed.sources ?? []).filter(
        (candidate) => catalogIdentity(feed, candidate) === patch.sourceId,
      ),
    );
    if (!matches.length) {
      unmatched.push(patch);
      continue;
    }
    for (const source of matches) {
      source.skip = patch.skip;
      if (!patch.skip) break;
    }
    applied++;
  }
  feeds.sort((a, b) => a.region.localeCompare(b.region));
  for (const feed of feeds) {
    feed.sources?.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }
  return { applied, added, quarantined, unmatched };
}
